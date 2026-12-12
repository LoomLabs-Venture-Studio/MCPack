/**
 * Identity configuration: the trusted issuers, the endpoint audiences, the
 * verifier and the static principal, validated and frozen at startup
 * (D-17-15, D-17-16, D-17-18, D-17-20).
 *
 * Same pattern as the role snapshot in roles.ts: read own keys only, copy into
 * frozen objects, validate the copy, and throw `MCPack: …` on any unsafe
 * setup. Refusal messages quote names with JSON.stringify and never contain a
 * token or claim value.
 *
 * @since v2.0 (Phase 17)
 */
import type { OAuthTokenVerifier } from '@modelcontextprotocol/server';
import { hasLoneSurrogate } from '../canonical.js';
import { PERSISTED_LIMITS } from '../contracts.js';
import type { IdentityResolver, PersonResolver } from '../contracts.js';
import { describeValue, isPrototypeMemberName } from '../roles.js';

// ─── Public types ───

/**
 * How a trusted issuer names tenants (D-17-16): `'single'` for a single-tenant
 * issuer (the tenant is its namespace), or the claim that carries the tenant
 * label (the tenant is `<namespace>/<label>`).
 *
 * @since v2.0 (Phase 17)
 */
export type TenantMode = 'single' | { readonly claim: string };

/**
 * Where the person key comes from (RT-03): a stable person claim (for example
 * Entra `oid`), or a PersonResolver with a version string that changes when
 * its answers change.
 *
 * @since v2.0 (Phase 17)
 */
export type PersonSource = { readonly claim: string } | { readonly resolver: PersonResolver; readonly version: string };

/**
 * One trusted token issuer.
 *
 * @since v2.0 (Phase 17)
 */
export interface TrustedIssuerConfig {
  /** The issuer URL, compared exactly with the token's `iss`. */
  issuer: string;
  /** Operator-chosen tenant namespace, matching /^[A-Za-z0-9_-]{1,32}$/. Issuers may share one. */
  namespace: string;
  tenant: TenantMode;
  person: PersonSource;
  /**
   * True only if this issuer gives every client the same `sub` for a person.
   * Required, with discovery metadata listing `public`, for `person: { claim: 'sub' }`.
   */
  publicSubjects?: boolean;
  /** Claim names copied into `Principal.claims` for role mapping (string, number and boolean values only). */
  claims?: readonly string[];
}

/**
 * What MCPack needs from an issuer's OIDC discovery document.
 *
 * @since v2.0 (Phase 17)
 */
export interface IssuerMetadata {
  /** `subject_types_supported` from the discovery document. */
  subjectTypesSupported?: readonly string[];
}

/**
 * The whole principal for the static resolver (stdio and tests, D-17-18).
 * Whether `role` exists is checked where the roles are known.
 *
 * @since v2.0 (Phase 17)
 */
export interface StaticPrincipalConfig {
  /** Issuer label, for example 'static'. */
  issuer: string;
  subject: string;
  /** Canonical tenant. */
  tenant: string;
  /** Person key. */
  userKey: string;
  role: string;
  clientId?: string;
}

/**
 * The identity configuration.
 *
 * @since v2.0 (Phase 17)
 */
export interface IdentityConfig {
  issuers?: readonly TrustedIssuerConfig[];
  /** Audience (RFC 8707 resource URL) of each endpoint. */
  resources?: { mcp?: string; approver?: string };
  verifier?: OAuthTokenVerifier;
  /**
   * Discovery metadata per issuer URL, for a verifier that does not expose
   * `metadata` itself. When both are given, every source must list `public`.
   */
  issuerMetadata?: ReadonlyMap<string, IssuerMetadata> | Readonly<Record<string, IssuerMetadata>>;
  resolver?: IdentityResolver;
  static?: StaticPrincipalConfig;
  allowStaticOverHttp?: boolean;
  /** For the Protected Resource Metadata document. Default: the trusted issuer URLs, in config order. */
  authorizationServers?: readonly string[];
}

/**
 * One trusted issuer as the snapshot holds it.
 *
 * @since v2.0 (Phase 17)
 */
export interface FrozenIssuer {
  readonly issuer: string;
  readonly namespace: string;
  readonly tenant: TenantMode;
  readonly person: PersonSource;
  readonly publicSubjects: boolean;
  /** The claims allowlist, without duplicates. */
  readonly claims: readonly string[];
}

/**
 * The validated identity configuration. Frozen; `issuers` is a read-only Map
 * keyed by the exact issuer URL. `verifier` and `resolver` are the caller's
 * objects, kept by reference.
 *
 * @since v2.0 (Phase 17)
 */
export interface IdentitySnapshot {
  readonly issuers: ReadonlyMap<string, FrozenIssuer>;
  readonly resources: Readonly<{ mcp?: string; approver?: string }>;
  readonly verifier?: OAuthTokenVerifier;
  readonly resolver?: IdentityResolver;
  readonly static?: Readonly<StaticPrincipalConfig>;
  readonly allowStaticOverHttp: boolean;
  readonly authorizationServers: readonly string[];
}

// ─── Public API ───

/**
 * Validate the gate mode. Phase 17 implements only `'enforce'`, the default
 * (D-17-20); `'watch'` is refused until watch-only mode exists.
 *
 * @since v2.0 (Phase 17)
 */
export function resolveGateMode(mode: unknown): 'enforce' {
  if (mode === undefined || mode === 'enforce') return 'enforce';
  if (mode === 'watch') {
    throw new Error(
      'MCPack: config.mode is "watch", but watch-only mode is not available yet. ' +
        "Use 'enforce' or leave mode out.",
    );
  }
  throw new Error(`MCPack: config.mode must be 'enforce' (the default), but it is ${describeValue(mode)}.`);
}

/**
 * True when a person source names a claim. An own-property check, so a
 * `claim` inherited from a polluted Object.prototype never turns a resolver
 * source into a claim source (QA W3-L1).
 *
 * @since v2.0 (Phase 17)
 */
export function isClaimPersonSource(source: PersonSource): source is { readonly claim: string } {
  return Object.hasOwn(source, 'claim');
}

/**
 * Copy, validate and freeze the identity configuration at startup.
 *
 * Refuses: a duplicate issuer; a bad namespace; a missing or malformed tenant
 * mode; an issuer with neither a person claim nor a versioned PersonResolver;
 * `sub` as the person claim unless `publicSubjects` is true and every
 * discovery metadata source for that issuer lists `public` (no metadata, as
 * when discovery is unreachable, refuses); an endpoint audience that is not
 * an absolute https URL (http only on a loopback host); one audience for both
 * endpoints; unknown keys; and any value of the wrong type.
 *
 * Without a configuration, the snapshot trusts no issuer.
 *
 * @since v2.0 (Phase 17)
 */
export function snapshotIdentityConfig(input: IdentityConfig | undefined, opts: { mode: 'enforce' }): IdentitySnapshot {
  resolveGateMode(own(opts, 'mode'));
  if (input === undefined) {
    return Object.freeze({
      issuers: new ReadonlyIssuerMap([]),
      resources: Object.freeze({}),
      allowStaticOverHttp: false,
      authorizationServers: Object.freeze([]),
    });
  }
  if (!isObject(input)) {
    throw new Error(`MCPack: identity must be an object, but it is ${describeValue(input)}.`);
  }
  refuseUnknownKeys(input, IDENTITY_KEYS, 'identity');

  const verifier = readVerifier(own(input, 'verifier'));
  const metadataSources: Array<ReadonlyMap<unknown, unknown>> = [];
  const operatorMetadata = readMetadata(own(input, 'issuerMetadata'), 'identity.issuerMetadata');
  if (operatorMetadata !== undefined) metadataSources.push(operatorMetadata);
  if (verifier !== undefined) {
    // A verifier is a live object whose members may live on its class prototype.
    const verifierMetadata = readMetadata(member(verifier, 'metadata'), 'identity.verifier.metadata');
    if (verifierMetadata !== undefined) metadataSources.push(verifierMetadata);
  }

  const issuers = snapshotIssuers(own(input, 'issuers'), metadataSources);
  const resources = snapshotResources(own(input, 'resources'));

  const resolver = own(input, 'resolver');
  if (resolver !== undefined && typeof resolver !== 'function') {
    throw new Error(`MCPack: identity.resolver must be a function, but it is ${describeValue(resolver)}.`);
  }

  const staticConfig = snapshotStatic(own(input, 'static'));

  const allowStaticOverHttp = own(input, 'allowStaticOverHttp');
  if (allowStaticOverHttp !== undefined && typeof allowStaticOverHttp !== 'boolean') {
    throw new Error(
      `MCPack: identity.allowStaticOverHttp must be true or false, but it is ${describeValue(allowStaticOverHttp)}.`,
    );
  }

  const servers = own(input, 'authorizationServers');
  let authorizationServers: readonly string[];
  if (servers === undefined) {
    authorizationServers = Object.freeze([...issuers.keys()]);
  } else if (Array.isArray(servers)) {
    const list = ownItems(servers);
    authorizationServers = Object.freeze(list.map((url, i) => checkUrl(url, `identity.authorizationServers[${i}]`)));
  } else {
    throw new Error(
      `MCPack: identity.authorizationServers must be an array of URLs, but it is ${describeValue(servers)}.`,
    );
  }

  const snapshot: IdentitySnapshot = {
    issuers,
    resources,
    ...(verifier !== undefined ? { verifier } : {}),
    ...(resolver !== undefined ? { resolver: resolver as IdentityResolver } : {}),
    ...(staticConfig !== undefined ? { static: staticConfig } : {}),
    allowStaticOverHttp: allowStaticOverHttp === true,
    authorizationServers,
  };
  return Object.freeze(snapshot);
}

// ─── Internal ───

const IDENTITY_KEYS: readonly string[] = [
  'issuers',
  'resources',
  'verifier',
  'issuerMetadata',
  'resolver',
  'static',
  'allowStaticOverHttp',
  'authorizationServers',
];
const ISSUER_KEYS: readonly string[] = ['issuer', 'namespace', 'tenant', 'person', 'publicSubjects', 'claims'];
const RESOURCE_KEYS: readonly string[] = ['mcp', 'approver'];
const STATIC_KEYS: readonly string[] = ['issuer', 'subject', 'tenant', 'userKey', 'role', 'clientId'];
const STATIC_REQUIRED: readonly string[] = ['issuer', 'subject', 'tenant', 'userKey', 'role'];

const NAMESPACE_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
/** Printable ASCII with no spaces: a URL as an issuer or audience is compared exactly. */
const URL_CHARACTERS = /^[\x21-\x7E]+$/;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * A Map that refuses changes once built, so the snapshot's issuer table is
 * frozen like the rest of it.
 */
class ReadonlyIssuerMap extends Map<string, FrozenIssuer> {
  constructor(entries: Iterable<readonly [string, FrozenIssuer]>) {
    super();
    for (const [issuer, entry] of entries) super.set(issuer, entry);
    Object.freeze(this);
  }

  override set(): this {
    throw new TypeError('MCPack: the identity snapshot is read-only.');
  }

  override delete(): boolean {
    throw new TypeError('MCPack: the identity snapshot is read-only.');
  }

  override clear(): void {
    throw new TypeError('MCPack: the identity snapshot is read-only.');
  }
}

/** A non-null object that is not an array. */
function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An own property, or undefined: inherited (prototype) keys never configure anything. */
function own(source: object, key: string): unknown {
  return Object.hasOwn(source, key) ? (source as Record<string, unknown>)[key] : undefined;
}

/**
 * A member of a live object such as a verifier, which may sit on its class
 * prototype, but never one inherited from Object.prototype (QA W3-L1).
 */
function member(source: object, key: string): unknown {
  for (let holder: object | null = source; holder !== null && holder !== Object.prototype; holder = Object.getPrototypeOf(holder)) {
    if (Object.hasOwn(holder, key)) return (source as Record<string, unknown>)[key];
  }
  return undefined;
}

/** The slots of an array, each read as an own property: a hole is undefined, never filled from the prototype. */
function ownItems(list: readonly unknown[]): unknown[] {
  return Array.from({ length: list.length }, (_, i) => own(list, `${i}`));
}

function refuseUnknownKeys(source: object, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(source)) {
    if (!allowed.includes(key)) {
      throw new Error(
        `MCPack: ${where} has the unknown key ${JSON.stringify(key)}; ` +
          `it accepts ${allowed.map((name) => JSON.stringify(name)).join(', ')}.`,
      );
    }
  }
}

/**
 * An absolute https URL, or http on a loopback host, with no query, fragment
 * or credentials. Returns the string unchanged: it is compared exactly.
 */
function checkUrl(value: unknown, field: string): string {
  if (typeof value === 'string' && URL_CHARACTERS.test(value) && URL.canParse(value)) {
    const url = new URL(value);
    const schemeOk = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));
    const extrasAbsent = !value.includes('?') && !value.includes('#') && url.username === '' && url.password === '';
    if (schemeOk && extrasAbsent) return value;
  }
  throw new Error(
    `MCPack: ${field} must be an absolute https: URL (http: only on localhost, 127.0.0.1 or [::1]) ` +
      `with no query, fragment or credentials, but it is ${describeValue(value)}.`,
  );
}

/** A non-empty string, or throw naming the field. */
function nonEmptyString(value: unknown, where: string): string {
  if (typeof value === 'string' && value !== '') return value;
  throw new Error(`MCPack: ${where} must be a non-empty string, but it is ${describeValue(value)}.`);
}

/**
 * The refusal of a configured string with a lone (unpaired) UTF-16 surrogate,
 * which canonical JSON refuses in the configuration fingerprint: it names the
 * field, never the value (D-20-16).
 */
function loneSurrogateError(where: string): Error {
  return new Error(`MCPack: ${where} has a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses.`);
}

/** A claim name: a non-empty string that is not an Object.prototype member name and has no lone surrogate. */
function claimName(value: unknown, where: string): string {
  const name = nonEmptyString(value, where);
  if (hasLoneSurrogate(name)) throw loneSurrogateError(where);
  if (isPrototypeMemberName(name)) {
    throw new Error(
      `MCPack: ${where} is ${JSON.stringify(name)}, the name of an Object.prototype member, ` +
        'which MCPack refuses as a claim name.',
    );
  }
  return name;
}

function readVerifier(value: unknown): OAuthTokenVerifier | undefined {
  if (value === undefined) return undefined;
  if (isObject(value) && typeof member(value, 'verifyAccessToken') === 'function') {
    return value as OAuthTokenVerifier;
  }
  throw new Error(
    `MCPack: identity.verifier must be a token verifier with a verifyAccessToken method, but it is ${describeValue(value)}.`,
  );
}

/** Copy discovery metadata given as a Map or as an object keyed by issuer URL. */
function readMetadata(value: unknown, field: string): ReadonlyMap<unknown, unknown> | undefined {
  if (value === undefined) return undefined;
  if (value instanceof Map) return new Map(value);
  if (isObject(value)) return new Map(Object.keys(value).map((key) => [key, own(value, key)]));
  throw new Error(`MCPack: ${field} must be a Map or an object keyed by issuer URL, but it is ${describeValue(value)}.`);
}

function snapshotIssuers(
  value: unknown,
  metadataSources: ReadonlyArray<ReadonlyMap<unknown, unknown>>,
): ReadonlyIssuerMap {
  if (value === undefined) return new ReadonlyIssuerMap([]);
  if (!Array.isArray(value)) {
    throw new Error(`MCPack: identity.issuers must be an array of trusted issuers, but it is ${describeValue(value)}.`);
  }
  const list = ownItems(value);
  const seen = new Map<string, number>();
  const entries: Array<readonly [string, FrozenIssuer]> = [];
  list.forEach((raw, i) => {
    const entry = snapshotIssuer(raw, i, seen, metadataSources);
    seen.set(entry.issuer, i);
    entries.push([entry.issuer, entry]);
  });
  return new ReadonlyIssuerMap(entries);
}

function snapshotIssuer(
  raw: unknown,
  i: number,
  seen: ReadonlyMap<string, number>,
  metadataSources: ReadonlyArray<ReadonlyMap<unknown, unknown>>,
): FrozenIssuer {
  const field = `identity.issuers[${i}]`;
  if (!isObject(raw)) {
    throw new Error(`MCPack: ${field} must be a trusted issuer object, but it is ${describeValue(raw)}.`);
  }
  refuseUnknownKeys(raw, ISSUER_KEYS, field);

  const issuer = checkUrl(own(raw, 'issuer'), `${field}.issuer`);
  const q = JSON.stringify(issuer);
  const earlier = seen.get(issuer);
  if (earlier !== undefined) {
    throw new Error(
      `MCPack: ${field} repeats issuer ${q}, already trusted at identity.issuers[${earlier}]; ` +
        'a duplicate issuer is refused. List each trusted issuer once.',
    );
  }

  const namespace = own(raw, 'namespace');
  if (typeof namespace !== 'string' || !NAMESPACE_PATTERN.test(namespace)) {
    throw new Error(
      `MCPack: ${field}.namespace of issuer ${q} must match /^[A-Za-z0-9_-]{1,32}$/, ` +
        `but it is ${describeValue(namespace)}.`,
    );
  }

  const tenant = snapshotTenant(own(raw, 'tenant'), `${field}.tenant`, q);
  const person = snapshotPerson(own(raw, 'person'), `${field}.person`, q);

  const publicSubjects = own(raw, 'publicSubjects');
  if (publicSubjects !== undefined && typeof publicSubjects !== 'boolean') {
    throw new Error(
      `MCPack: ${field}.publicSubjects of issuer ${q} must be true or false, but it is ${describeValue(publicSubjects)}.`,
    );
  }

  const claims = snapshotClaims(own(raw, 'claims'), `${field}.claims`, q);

  if (isClaimPersonSource(person) && person.claim === 'sub') {
    refusePairwiseSub(issuer, publicSubjects === true, metadataSources);
  }

  return Object.freeze({
    issuer,
    namespace,
    tenant,
    person,
    publicSubjects: publicSubjects === true,
    claims,
  });
}

function snapshotTenant(value: unknown, field: string, q: string): TenantMode {
  if (value === 'single') return 'single';
  if (value === undefined) {
    throw new Error(
      `MCPack: issuer ${q} has no tenant mode (${field}). ` +
        "Set it to 'single' for a single-tenant issuer, or to { claim: \"<tenant claim>\" }.",
    );
  }
  if (!isObject(value)) {
    throw new Error(
      `MCPack: ${field} of issuer ${q} must be 'single' or { claim: "<tenant claim>" }, ` +
        `but it is ${describeValue(value)}.`,
    );
  }
  refuseUnknownKeys(value, ['claim'], `${field} of issuer ${q}`);
  return Object.freeze({ claim: claimName(own(value, 'claim'), `${field}.claim of issuer ${q}`) });
}

function snapshotPerson(value: unknown, field: string, q: string): PersonSource {
  const missing = new Error(
    `MCPack: issuer ${q} has no person source (${field}). Set it to { claim: "<stable person claim>" }, ` +
      'for example "oid", or to { resolver, version }; enforce mode refuses a trusted issuer without one.',
  );
  if (value === undefined) throw missing;
  if (!isObject(value)) {
    throw new Error(
      `MCPack: ${field} of issuer ${q} must be { claim } or { resolver, version }, but it is ${describeValue(value)}.`,
    );
  }
  refuseUnknownKeys(value, ['claim', 'resolver', 'version'], `${field} of issuer ${q}`);

  const hasClaim = Object.hasOwn(value, 'claim');
  const hasResolver = Object.hasOwn(value, 'resolver');
  if (hasClaim && hasResolver) {
    throw new Error(
      `MCPack: ${field} of issuer ${q} sets both claim and resolver, so which one gives the person key is ambiguous. ` +
        'Keep one.',
    );
  }
  if (hasResolver) {
    const resolver = own(value, 'resolver');
    if (typeof resolver !== 'function') {
      throw new Error(`MCPack: ${field}.resolver of issuer ${q} must be a function, but it is ${describeValue(resolver)}.`);
    }
    const version = own(value, 'version');
    if (typeof version !== 'string' || version === '') {
      throw new Error(
        `MCPack: ${field} of issuer ${q} sets a resolver without a version; set ${field}.version to a non-empty ` +
          `string that changes whenever the resolver's answers change. It is ${describeValue(version)}.`,
      );
    }
    if (hasLoneSurrogate(version)) throw loneSurrogateError(`${field}.version of issuer ${q}`);
    return Object.freeze({ resolver: resolver as PersonResolver, version });
  }
  if (hasClaim) {
    return Object.freeze({ claim: claimName(own(value, 'claim'), `${field}.claim of issuer ${q}`) });
  }
  throw missing;
}

/**
 * The claims allowlist: claim names (see {@link claimName}) of at most
 * `claimNameBytes` UTF-8 bytes each, at most `principalClaims` of them once
 * duplicates are dropped (draft §7). A principal holds no more, so a larger
 * allowlist would have every token that carries its claims refused.
 */
function snapshotClaims(value: unknown, field: string, q: string): readonly string[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) {
    throw new Error(`MCPack: ${field} of issuer ${q} must be an array of claim names, but it is ${describeValue(value)}.`);
  }
  const list = ownItems(value);
  const names = list.map((name, i) => {
    const where = `${field}[${i}] of issuer ${q}`;
    const checked = claimName(name, where);
    const bytes = Buffer.byteLength(checked, 'utf8');
    if (bytes > PERSISTED_LIMITS.claimNameBytes) {
      throw new Error(
        `MCPack: ${where} is ${bytes} bytes long; claim names are at most ${PERSISTED_LIMITS.claimNameBytes} bytes ` +
          '(UTF-8, PERSISTED_LIMITS.claimNameBytes).',
      );
    }
    return checked;
  });
  const unique = [...new Set(names)];
  if (unique.length > PERSISTED_LIMITS.principalClaims) {
    throw new Error(
      `MCPack: ${field} of issuer ${q} names ${unique.length} claims; a principal holds at most ` +
        `${PERSISTED_LIMITS.principalClaims} (PERSISTED_LIMITS.principalClaims), so every token carrying them would be refused.`,
    );
  }
  return Object.freeze(unique);
}

/**
 * RT-03: `sub` is a person key only for an issuer that gives every client the
 * same `sub`. The operator must say so, and every discovery metadata source
 * for the issuer must list `public`. No metadata (discovery unreachable or not
 * supplied) fails closed.
 */
function refusePairwiseSub(
  issuer: string,
  publicSubjects: boolean,
  metadataSources: ReadonlyArray<ReadonlyMap<unknown, unknown>>,
): void {
  const q = JSON.stringify(issuer);
  const prefix = `MCPack: issuer ${q} names "sub" as its person claim`;
  const advice = 'Name a stable person claim (for example "oid") instead.';
  if (!publicSubjects) {
    throw new Error(
      `${prefix}, but publicSubjects is not true. A pairwise or per-app sub does not identify a person across ` +
        `clients. ${advice} Set publicSubjects: true only if this issuer gives every client the same sub.`,
    );
  }
  const found = metadataSources.filter((source) => source.has(issuer)).map((source) => source.get(issuer));
  if (found.length === 0) {
    throw new Error(
      `${prefix}, but no discovery metadata is available for it (discovery unreachable or not supplied), ` +
        `so MCPack cannot confirm it issues public subject identifiers. ${advice}`,
    );
  }
  for (const metadata of found) {
    const listed: unknown = isObject(metadata) ? own(metadata, 'subjectTypesSupported') : undefined;
    const types = Array.isArray(listed) ? ownItems(listed) : undefined;
    if (types === undefined || !types.every((type) => typeof type === 'string')) {
      throw new Error(
        `${prefix}, but its discovery metadata has no list of subject types (subjectTypesSupported), ` +
          `so MCPack cannot confirm it issues public subject identifiers. ${advice}`,
      );
    }
    if (!types.includes('public')) {
      throw new Error(
        `${prefix}, but its discovery metadata lists subject types ${JSON.stringify(types)} without "public", ` +
          `so its sub values differ per client. ${advice}`,
      );
    }
  }
}

function snapshotResources(value: unknown): Readonly<{ mcp?: string; approver?: string }> {
  if (value === undefined) return Object.freeze({});
  if (!isObject(value)) {
    throw new Error(`MCPack: identity.resources must be an object, but it is ${describeValue(value)}.`);
  }
  refuseUnknownKeys(value, RESOURCE_KEYS, 'identity.resources');
  const rawMcp = own(value, 'mcp');
  const rawApprover = own(value, 'approver');
  const mcp = rawMcp === undefined ? undefined : checkUrl(rawMcp, 'identity.resources.mcp');
  const approver = rawApprover === undefined ? undefined : checkUrl(rawApprover, 'identity.resources.approver');
  if (mcp !== undefined && approver !== undefined && new URL(mcp).href === new URL(approver).href) {
    throw new Error(
      `MCPack: identity.resources.mcp and identity.resources.approver are the same resource ` +
        `(${JSON.stringify(mcp)} and ${JSON.stringify(approver)}); each endpoint needs its own audience, ` +
        'so a token for one is never accepted at the other.',
    );
  }
  return Object.freeze({
    ...(mcp !== undefined ? { mcp } : {}),
    ...(approver !== undefined ? { approver } : {}),
  });
}

function snapshotStatic(value: unknown): Readonly<StaticPrincipalConfig> | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) {
    throw new Error(`MCPack: identity.static must be an object, but it is ${describeValue(value)}.`);
  }
  refuseUnknownKeys(value, STATIC_KEYS, 'identity.static');
  const copy: Record<string, string> = {};
  for (const key of STATIC_REQUIRED) copy[key] = nonEmptyString(own(value, key), `identity.static.${key}`);
  const clientId = own(value, 'clientId');
  if (clientId !== undefined) copy.clientId = nonEmptyString(clientId, 'identity.static.clientId');
  return Object.freeze(copy as unknown as StaticPrincipalConfig);
}
