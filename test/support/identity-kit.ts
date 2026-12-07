/**
 * Test identity kit (D-17-22): a local test issuer with in-memory keys, token
 * minting for both endpoint audiences, forged attack tokens, delegation
 * chains, pairwise subjects, a loopback OIDC discovery + JWKS server, and the
 * adapter-shaped `VerifiedToken` builder.
 *
 * Test-only. Nothing under `src/` imports this file, and it never ships in
 * `dist` (D6: MCPack verifies callers and never issues identity). Every key
 * is generated per run with `node:crypto`, so no real or recorded token
 * exists in the repository (D-17-03). Hosts use the reserved `.invalid` TLD
 * or loopback.
 *
 * The exported names are a Phase 18 contract (test IA-6): keep them stable.
 * @since v2.0 (Phase 17)
 */
import { createHmac, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import type { KeyObject, webcrypto } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

// ─── Constants ───

/** Audience (RFC 8707 resource) of the agent-facing MCP endpoint in tests. */
export const AUDIENCE_MCP = 'https://gate.test.invalid/mcp';
/** Audience of the approver endpoint in tests (Phase 18 groundwork, D-17-21). */
export const AUDIENCE_APPROVER = 'https://gate.test.invalid/approver';
/** Issuer URL a `TestIssuer` uses when none is given. */
export const DEFAULT_ISSUER = 'https://issuer.test.invalid';

const DEFAULT_TTL_SECONDS = 300;
/** A `crit` extension that no verifier understands, so a correct one refuses the token. */
const CRIT_PARAM = 'urn:mcpack-test:must-understand';
/** A token-supplied key URL that a correct verifier never fetches. */
const ATTACKER_JKU = 'https://keys.attacker.test.invalid/jwks.json';
/** Padding that pushes a token past the verifier's 16 KiB default cap. */
const OVERSIZE_PAD_CHARS = 17 * 1024;

// ─── Types ───

/**
 * Key kinds a `TestIssuer` can hold. `ES256-on-P384` is a P-384 key that the
 * header and the JWK advertise as ES256 (curve not bound to the algorithm).
 * `RS256-weak` is a 1024-bit RSA key advertised as RS256.
 */
export type KitKeyAlg = 'ES256' | 'RS256' | 'ES256-on-P384' | 'RS256-weak';

/** The `alg` a key kind advertises in the JWS header and its JWK. */
export type AdvertisedAlg = 'ES256' | 'RS256';

/** Attack tokens `TestIssuer.forge` can make. */
export type ForgeKind =
  | 'alg-none'
  | 'hs256-public-key'
  | 'bad-signature'
  | 'der-signature'
  | 'invalid-base64url'
  | 'two-segments'
  | 'crit-header'
  | 'jku-header'
  | 'oversize';

/**
 * Options for `mint` and `forge`.
 * - `aud`, `nbf` and `exp` take any value (string, array, number, object) and
 *   win over the same names in `claims`; leave one out with `omit`.
 * - `kid` picks the signing key and its header `kid` (default `activeKid`).
 * - `header` is merged into the JWS header last; an `undefined` member removes it.
 * - `nowSeconds` fixes `iat`, `nbf` and `exp`; `ttlSeconds` (default 300, may be negative) sets `exp`.
 */
export interface MintOptions {
  aud?: unknown;
  ttlSeconds?: number;
  nbf?: unknown;
  exp?: unknown;
  kid?: string;
  header?: Record<string, unknown>;
  omit?: readonly string[];
  nowSeconds?: number;
}

/** Options for `mintPairwise`: `personClaim` names the stable person claim (default `oid`). */
export interface PairwiseOptions extends MintOptions {
  personClaim?: string;
}

/** A published key: the public JWK plus `kid`, the advertised `alg` and `use: 'sig'`. Never a private member. */
export type KitJwk = webcrypto.JsonWebKey & { kid: string; alg: AdvertisedAlg; use: 'sig' };

/** A compact JWS split into its parts. */
export interface DecodedJwt {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signature: Buffer;
  /** `<header segment>.<payload segment>`, the bytes the signature covers. */
  signingInput: string;
}

/** Options for `actChain`. */
export interface ActChainOptions {
  /** 0-based hop indexes (0 = nearest actor) that carry no `iss`. */
  issuerless?: readonly number[];
  /** Exact UTF-8 byte length of every hop's `sub` (ASCII padding). */
  subjectBytes?: number;
  /** `iss` of every hop that has one (default `DEFAULT_ISSUER`). */
  issuer?: string;
}

interface KitKey {
  readonly kitAlg: KitKeyAlg;
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  readonly jwk: Readonly<KitJwk>;
}

// ─── Helpers ───

const ADVERTISED: Readonly<Record<KitKeyAlg, AdvertisedAlg>> = Object.freeze({
  ES256: 'ES256',
  'ES256-on-P384': 'ES256',
  RS256: 'RS256',
  'RS256-weak': 'RS256',
});

function b64u(data: Buffer | string): string {
  return Buffer.from(data).toString('base64url');
}

function jsonSegment(value: unknown): string {
  return b64u(JSON.stringify(value));
}

function assertKitAlg(alg: unknown): asserts alg is KitKeyAlg {
  if (typeof alg !== 'string' || !Object.hasOwn(ADVERTISED, alg)) {
    throw new Error(`TestIssuer: unknown key algorithm ${JSON.stringify(alg)}`);
  }
}

function generateKey(kitAlg: KitKeyAlg): { privateKey: KeyObject; publicKey: KeyObject } {
  switch (kitAlg) {
    case 'ES256':
      return generateKeyPairSync('ec', { namedCurve: 'P-256' });
    case 'ES256-on-P384':
      return generateKeyPairSync('ec', { namedCurve: 'P-384' });
    case 'RS256':
      return generateKeyPairSync('rsa', { modulusLength: 2048 });
    case 'RS256-weak':
      return generateKeyPairSync('rsa', { modulusLength: 1024 });
  }
}

/** SHA-256 signature: IEEE P1363 (r||s) for EC unless `der` is asked for; PKCS#1 v1.5 for RSA. */
function signInput(key: KitKey, input: string, dsaEncoding: 'ieee-p1363' | 'der' = 'ieee-p1363'): Buffer {
  if (key.privateKey.asymmetricKeyType === 'ec') {
    return sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding });
  }
  return sign('sha256', Buffer.from(input), key.privateKey);
}

/** Split a compact JWS and JSON-decode its header and payload. Throws unless there are three segments. */
export function decodeJwt(token: string): DecodedJwt {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error(`decodeJwt: expected 3 segments, got ${parts.length}`);
  const [header, payload, signature] = parts as [string, string, string];
  return {
    header: JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as Record<string, unknown>,
    payload: JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>,
    signature: Buffer.from(signature, 'base64url'),
    signingInput: `${header}.${payload}`,
  };
}

// ─── TestIssuer ───

/**
 * A stand-in identity provider: holds private keys in memory, publishes a
 * JWKS, mints access tokens and forges attack tokens. All state lives on the
 * instance.
 *
 * Default claims on `mint`: `iss`, `sub: 'user-1'`, `client_id: 'app-a'`,
 * `scope: 'mcp'`, `oid: 'person-1'`, `tid: 'tenant-1'`, `aud: AUDIENCE_MCP`,
 * `iat`, `nbf`, `exp`, and a random `jti`. Header: `{ alg, typ: 'at+jwt', kid }`.
 * Two issuers therefore emit the same tenant label `tenant-1` by default.
 */
export class TestIssuer {
  readonly issuer: string;
  /** Key kind `rotate()` creates when none is given. */
  readonly alg: KitKeyAlg;
  /** Kid of the key `mint` and `forge` sign with by default. */
  activeKid = '';
  readonly #keys = new Map<string, KitKey>();
  readonly #pairwiseSecret = randomBytes(32);

  constructor(opts: { issuer?: string; alg?: KitKeyAlg } = {}) {
    const alg = opts.alg ?? 'ES256';
    assertKitAlg(alg);
    this.issuer = opts.issuer ?? DEFAULT_ISSUER;
    this.alg = alg;
    this.rotate();
  }

  /** Add a new signing key and make it active. Older keys stay published until retired. */
  rotate(opts: { alg?: KitKeyAlg } = {}): string {
    const kitAlg = opts.alg ?? this.alg;
    assertKitAlg(kitAlg);
    const { privateKey, publicKey } = generateKey(kitAlg);
    const kid = `k-${randomUUID()}`;
    const jwk: KitJwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: ADVERTISED[kitAlg], use: 'sig' };
    this.#keys.set(kid, { kitAlg, privateKey, publicKey, jwk: Object.freeze(jwk) });
    this.activeKid = kid;
    return kid;
  }

  /** Stop publishing a key and forget its private half. Unknown kids are ignored. */
  retire(kid: string): void {
    this.#keys.delete(kid);
  }

  /** The published key set (fresh copies; public members only). */
  jwks(): { keys: KitJwk[] } {
    return { keys: [...this.#keys.values()].map((k) => ({ ...k.jwk })) };
  }

  /** Mint a validly signed access token. See `MintOptions` for overrides. */
  mint(claims: Record<string, unknown> = {}, opts: MintOptions = {}): string {
    const { key, header, payload } = this.#prepare(claims, opts);
    return this.#seal({ ...header, ...opts.header }, payload, key);
  }

  /**
   * Mint for a pairwise-subject issuer (RT-03): `sub` is derived from the
   * person and the client with this issuer's secret, so one person gets a
   * different `sub` per client but the same `personClaim` (default `oid`).
   */
  mintPairwise(person: string, clientId: string, opts: PairwiseOptions = {}): string {
    const { personClaim = 'oid', ...mintOpts } = opts;
    const sub = `pw-${createHmac('sha256', this.#pairwiseSecret)
      .update(`${clientId}\u0000${person}`)
      .digest('base64url')
      .slice(0, 22)}`;
    const omit = personClaim === 'oid' ? mintOpts.omit : [...(mintOpts.omit ?? []), 'oid'];
    return this.mint({ sub, client_id: clientId, [personClaim]: person }, { ...mintOpts, omit });
  }

  /**
   * Make an attack token. Each kind has exactly one defect; everything else
   * is what `mint` would produce (same claims and options):
   * - `alg-none`: header `alg: 'none'`, empty signature segment
   * - `hs256-public-key`: header `alg: 'HS256'`, HMAC-SHA256 keyed with the
   *   active key's SPKI PEM text (RS/HS key confusion, test IV-4)
   * - `bad-signature`: right length, one bit flipped
   * - `der-signature`: ES256 signature in DER instead of P1363 (EC keys only)
   * - `invalid-base64url`: a `$` inside the payload segment; signed over the
   *   raw segments, so only strict character checking refuses it
   * - `two-segments`: the signature segment is missing
   * - `crit-header`: a `crit` extension nobody understands
   * - `jku-header`: a `jku` naming an attacker URL (signed with the real key)
   * - `oversize`: longer than 16 KiB
   * `opts.header` is applied after the defect, so it can change e.g. the `jku` URL.
   */
  forge(kind: ForgeKind, claims: Record<string, unknown> = {}, opts: MintOptions = {}): string {
    const { key, header: base, payload } = this.#prepare(claims, opts);
    const header = (defect: Record<string, unknown> = {}): Record<string, unknown> => ({
      ...base,
      ...defect,
      ...opts.header,
    });
    switch (kind) {
      case 'alg-none':
        return `${jsonSegment(header({ alg: 'none' }))}.${jsonSegment(payload)}.`;
      case 'hs256-public-key': {
        const input = `${jsonSegment(header({ alg: 'HS256' }))}.${jsonSegment(payload)}`;
        const secret = key.publicKey.export({ type: 'spki', format: 'pem' });
        return `${input}.${b64u(createHmac('sha256', secret).update(input).digest())}`;
      }
      case 'bad-signature': {
        const input = `${jsonSegment(header())}.${jsonSegment(payload)}`;
        const signature = signInput(key, input);
        signature[0] = signature[0]! ^ 0x01;
        return `${input}.${b64u(signature)}`;
      }
      case 'der-signature': {
        if (key.privateKey.asymmetricKeyType !== 'ec') {
          throw new Error("TestIssuer.forge('der-signature') needs an EC signing key");
        }
        const input = `${jsonSegment(header())}.${jsonSegment(payload)}`;
        return `${input}.${b64u(signInput(key, input, 'der'))}`;
      }
      case 'invalid-base64url': {
        const segment = jsonSegment(payload);
        const middle = Math.floor(segment.length / 2);
        return this.#signRaw(jsonSegment(header()), `${segment.slice(0, middle)}$${segment.slice(middle)}`, key);
      }
      case 'two-segments':
        return `${jsonSegment(header())}.${jsonSegment(payload)}`;
      case 'crit-header':
        return this.#seal(header({ crit: [CRIT_PARAM], [CRIT_PARAM]: true }), payload, key);
      case 'jku-header':
        return this.#seal(header({ jku: ATTACKER_JKU }), payload, key);
      case 'oversize':
        return this.#seal(header(), { ...payload, x_pad: 'x'.repeat(OVERSIZE_PAD_CHARS) }, key);
      default:
        throw new Error(`TestIssuer.forge: unknown kind ${JSON.stringify(kind)}`);
    }
  }

  /**
   * Sign two raw segments as given (no encoding or checks) and return the
   * three-segment token. For hand-built malformed headers or payloads.
   */
  signSegments(headerSegment: string, payloadSegment: string, opts: { kid?: string } = {}): string {
    return this.#signRaw(headerSegment, payloadSegment, this.#key(opts.kid ?? this.activeKid));
  }

  #key(kid: string): KitKey {
    const key = this.#keys.get(kid);
    if (!key) throw new Error(`TestIssuer: no signing key ${JSON.stringify(kid)} (retired or never created)`);
    return key;
  }

  #prepare(
    claims: Record<string, unknown>,
    opts: MintOptions,
  ): { key: KitKey; header: Record<string, unknown>; payload: Record<string, unknown> } {
    const kid = opts.kid ?? this.activeKid;
    const key = this.#key(kid);
    const now = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
    const payload: Record<string, unknown> = {
      iss: this.issuer,
      sub: 'user-1',
      client_id: 'app-a',
      scope: 'mcp',
      oid: 'person-1',
      tid: 'tenant-1',
      aud: AUDIENCE_MCP,
      iat: now,
      nbf: now,
      exp: now + (opts.ttlSeconds ?? DEFAULT_TTL_SECONDS),
      jti: randomUUID(),
      ...claims,
    };
    if (opts.aud !== undefined) payload.aud = opts.aud;
    if (opts.nbf !== undefined) payload.nbf = opts.nbf;
    if (opts.exp !== undefined) payload.exp = opts.exp;
    for (const name of opts.omit ?? []) delete payload[name];
    return { key, header: { alg: ADVERTISED[key.kitAlg], typ: 'at+jwt', kid }, payload };
  }

  #seal(header: Record<string, unknown>, payload: Record<string, unknown>, key: KitKey): string {
    return this.#signRaw(jsonSegment(header), jsonSegment(payload), key);
  }

  #signRaw(headerSegment: string, payloadSegment: string, key: KitKey): string {
    const input = `${headerSegment}.${payloadSegment}`;
    return `${input}.${b64u(signInput(key, input))}`;
  }
}

// ─── Delegation chains ───

/**
 * Build a nested RFC 8693 `act` claim `depth` hops deep, nearest actor first
 * (hop 0 is the outermost `act`). Hop `i` has `sub: 'agent-<i+1>'` (padded to
 * `subjectBytes` when given) and `iss` unless `i` is listed in `issuerless`.
 * Returns `undefined` for depth 0.
 */
export function actChain(depth: number, opts: ActChainOptions = {}): Record<string, unknown> | undefined {
  if (!Number.isInteger(depth) || depth < 0) throw new RangeError('actChain: depth must be a non-negative integer');
  const { subjectBytes } = opts;
  if (subjectBytes !== undefined && (!Number.isInteger(subjectBytes) || subjectBytes < 1)) {
    throw new RangeError('actChain: subjectBytes must be a positive integer');
  }
  const issuerless = new Set(opts.issuerless ?? []);
  const issuer = opts.issuer ?? DEFAULT_ISSUER;
  let chain: Record<string, unknown> | undefined;
  for (let i = depth - 1; i >= 0; i--) {
    const base = `agent-${i + 1}`;
    const sub = subjectBytes === undefined ? base : `${base}-${'x'.repeat(subjectBytes)}`.slice(0, subjectBytes);
    const hop: Record<string, unknown> = { sub };
    if (!issuerless.has(i)) hop.iss = issuer;
    if (chain) hop.act = chain;
    chain = hop;
  }
  return chain;
}

// ─── Loopback issuer server ───

/** How a route answers instead of normally (see `IssuerServer.setResponseOverride`). */
export type ResponseOverride = 'redirect' | 'oversize' | 'not-json' | 'slow';

/** The two routes each issuer has: `<issuer>/jwks` and `<issuer>/.well-known/openid-configuration`. */
export type IssuerRoute = 'jwks' | 'discovery';

/** Options for `IssuerServer.addIssuer`. */
export interface AddIssuerOptions {
  alg?: KitKeyAlg;
  /** `subject_types_supported` in the discovery document (default `['public']`). */
  subjectTypesSupported?: readonly string[];
  /**
   * Members merged into the discovery document last, for negative tests: an
   * `undefined` member removes it (e.g. `subject_types_supported`), and an
   * `issuer` here makes the document disagree with the issuer URL.
   */
  discovery?: Readonly<Record<string, unknown>>;
}

/**
 * A loopback stand-in for real identity providers. Issuer `name` lives at
 * `${origin}/${name}`; its discovery document is at
 * `${issuer}/.well-known/openid-configuration` (`issuer`, `jwks_uri`,
 * `subject_types_supported`, `id_token_signing_alg_values_supported`) and its
 * key set at `${issuer}/jwks`. Other paths answer 404; other methods 405.
 */
export interface IssuerServer {
  /** `http://127.0.0.1:<port>` */
  readonly origin: string;
  /** Create a `TestIssuer` served at `${origin}/${name}` (`name`: 1-64 of `A-Z a-z 0-9 _ -`). */
  addIssuer(name: string, opts?: AddIssuerOptions): TestIssuer;
  /** Requests that reached the issuer's routes (counted on arrival, before any delay or override). */
  counts(name: string): { jwks: number; discovery: number };
  /** While on, every request fails at the connection (the socket is destroyed) and is not counted. */
  setUnreachable(on: boolean): void;
  /** Delay every JWKS answer by `ms` (0 turns it off), e.g. for concurrent-miss tests. */
  setJwksDelayMs(ms: number): void;
  /**
   * Make one issuer's route (default `'jwks'`) answer abnormally; `undefined` restores it:
   * - `redirect`: 302 to the same URL plus `?moved=1`, which answers normally
   * - `oversize`: a valid JSON document padded past 1 MiB
   * - `not-json`: 200 with a `text/html` body
   * - `slow`: never answers (the client's timeout or `close()` ends it)
   */
  setResponseOverride(name: string, kind: ResponseOverride | undefined, route?: IssuerRoute): void;
  /** Stop listening, drop open connections (including `slow` ones) and free the port. Idempotent. */
  close(): Promise<void>;
}

const DISCOVERY_PATH = '/.well-known/openid-configuration';
const ISSUER_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const OVERSIZE_BODY_CHARS = 1024 * 1024 + 1;
const MOVED_PARAM = 'moved';
const RESPONSE_OVERRIDES: ReadonlySet<string> = new Set<ResponseOverride>(['redirect', 'oversize', 'not-json', 'slow']);
const ISSUER_ROUTES: ReadonlySet<string> = new Set<IssuerRoute>(['jwks', 'discovery']);

interface IssuerEntry {
  readonly issuer: TestIssuer;
  readonly subjectTypes: readonly string[];
  readonly discovery: Readonly<Record<string, unknown>>;
  readonly counts: { jwks: number; discovery: number };
  readonly overrides: { jwks?: ResponseOverride; discovery?: ResponseOverride };
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

function routeOf(rest: string | undefined): IssuerRoute | undefined {
  if (rest === '/jwks') return 'jwks';
  if (rest === DISCOVERY_PATH) return 'discovery';
  return undefined;
}

/** Start a loopback issuer server on `127.0.0.1:<free port>`. Always `close()` it in `afterEach`/`afterAll`. */
export async function startIssuerServer(): Promise<IssuerServer> {
  const entries = new Map<string, IssuerEntry>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let unreachable = false;
  let jwksDelayMs = 0;
  let closing: Promise<void> | undefined;

  const server = createServer((req, res) => handle(req, res));
  server.on('connection', (socket) => {
    if (unreachable) socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const entryFor = (name: string): IssuerEntry => {
    const entry = entries.get(name);
    if (!entry) throw new Error(`IssuerServer: unknown issuer ${JSON.stringify(name)}`);
    return entry;
  };

  const discoveryDocument = (entry: IssuerEntry): Record<string, unknown> => ({
    issuer: entry.issuer.issuer,
    jwks_uri: `${entry.issuer.issuer}/jwks`,
    subject_types_supported: [...entry.subjectTypes],
    id_token_signing_alg_values_supported: [ADVERTISED[entry.issuer.alg]],
    ...entry.discovery,
  });

  function respond(res: ServerResponse, url: URL, body: Record<string, unknown>, override: ResponseOverride | undefined): void {
    if (res.destroyed || res.writableEnded) return;
    switch (override) {
      case 'redirect': {
        const target = new URL(url);
        target.searchParams.set(MOVED_PARAM, '1');
        res.writeHead(302, { location: target.href, 'cache-control': 'no-store' });
        res.end();
        return;
      }
      case 'oversize':
        sendJson(res, 200, { ...body, padding: 'x'.repeat(OVERSIZE_BODY_CHARS) });
        return;
      case 'not-json':
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end('<!doctype html><title>Not JSON</title><p>This is not a JSON document.</p>');
        return;
      case 'slow':
        return;
      default:
        sendJson(res, 200, body);
    }
  }

  function handle(req: IncomingMessage, res: ServerResponse): void {
    if (unreachable) {
      req.socket.destroy();
      return;
    }
    const raw = `${origin}${req.url ?? '/'}`;
    const url = URL.canParse(raw) ? new URL(raw) : undefined;
    const match = url ? /^\/([^/]+)(\/.*)$/.exec(url.pathname) : null;
    const entry = match ? entries.get(match[1]!) : undefined;
    const route = routeOf(match?.[2]);
    if (!url || !entry || !route) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'method_not_allowed' }, { allow: 'GET' });
      return;
    }
    entry.counts[route] += 1;
    const override = url.searchParams.has(MOVED_PARAM) ? undefined : entry.overrides[route];
    const answer = (): void =>
      respond(res, url, route === 'jwks' ? entry.issuer.jwks() : discoveryDocument(entry), override);
    if (route === 'jwks' && jwksDelayMs > 0) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        answer();
      }, jwksDelayMs);
      timer.unref();
      timers.add(timer);
      return;
    }
    answer();
  }

  return {
    origin,
    addIssuer(name: string, opts: AddIssuerOptions = {}): TestIssuer {
      if (closing) throw new Error('IssuerServer: the server is closed');
      if (typeof name !== 'string' || !ISSUER_NAME.test(name)) {
        throw new Error(`IssuerServer.addIssuer: name must match ${String(ISSUER_NAME)}`);
      }
      if (entries.has(name)) throw new Error(`IssuerServer.addIssuer: issuer ${JSON.stringify(name)} already exists`);
      const issuer = new TestIssuer({ issuer: `${origin}/${name}`, alg: opts.alg ?? 'ES256' });
      entries.set(name, {
        issuer,
        subjectTypes: Object.freeze([...(opts.subjectTypesSupported ?? ['public'])]),
        discovery: Object.freeze({ ...opts.discovery }),
        counts: { jwks: 0, discovery: 0 },
        overrides: {},
      });
      return issuer;
    },
    counts(name: string): { jwks: number; discovery: number } {
      const { jwks, discovery } = entryFor(name).counts;
      return { jwks, discovery };
    },
    setUnreachable(on: boolean): void {
      unreachable = on === true;
    },
    setJwksDelayMs(ms: number): void {
      if (!Number.isFinite(ms) || ms < 0) throw new RangeError('IssuerServer.setJwksDelayMs: ms must be a finite number >= 0');
      jwksDelayMs = ms;
    },
    setResponseOverride(name: string, kind: ResponseOverride | undefined, route: IssuerRoute = 'jwks'): void {
      const entry = entryFor(name);
      if (!ISSUER_ROUTES.has(route)) throw new Error(`IssuerServer.setResponseOverride: unknown route ${JSON.stringify(route)}`);
      if (kind === undefined) {
        delete entry.overrides[route];
        return;
      }
      if (!RESPONSE_OVERRIDES.has(kind)) {
        throw new Error(`IssuerServer.setResponseOverride: unknown override ${JSON.stringify(kind)}`);
      }
      entry.overrides[route] = kind;
    },
    close(): Promise<void> {
      closing ??= new Promise<void>((resolve, reject) => {
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      });
      return closing;
    },
  };
}

// ─── Adapter-shaped verified token ───

/**
 * The `AuthInfo` shape the OIDC adapter returns (pinned in plan 17-06), so
 * core mapping tests can skip real verification. `extra.claims` is a frozen
 * shallow copy of the payload; `extra.tenant` is present only when a
 * `tenantClaim` is given, as in the adapter.
 */
export interface KitVerifiedToken {
  token: string;
  clientId: string;
  scopes: string[];
  expiresAt?: number;
  resource?: URL;
  extra: {
    iss: unknown;
    sub: unknown;
    act: unknown;
    aud: unknown;
    tenant?: unknown;
    claims: Readonly<Record<string, unknown>>;
  };
}

/** `mint` options plus overrides for the derived fields. */
export interface ToVerifiedTokenOptions extends MintOptions {
  /** Default: the first string among `client_id` and `azp`, else `''`. */
  clientId?: string;
  /** Default: from `scope`, else `scp` (a space-separated string or an array of strings). */
  scopes?: readonly string[];
  /** Copy `payload[tenantClaim]` into `extra.tenant`, as the adapter does when configured. */
  tenantClaim?: string;
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((v): v is string => typeof v === 'string');
}

function scopesOf(payload: Record<string, unknown>): string[] {
  for (const name of ['scope', 'scp']) {
    const value = payload[name];
    if (typeof value === 'string') return value.split(' ').filter(Boolean);
    if (Array.isArray(value)) return value.filter((s): s is string => typeof s === 'string');
  }
  return [];
}

function singleUrlAudience(aud: unknown): string | undefined {
  const value: unknown = Array.isArray(aud) && aud.length === 1 ? aud[0] : aud;
  return typeof value === 'string' && URL.canParse(value) ? value : undefined;
}

/**
 * Mint a fresh token with `issuer` and wrap it the way the adapter would after
 * verifying it. `resource` is set only when `aud` is one URL string (or a
 * one-element array of one); `expiresAt` only when `exp` is a number.
 */
export function toVerifiedToken(
  issuer: TestIssuer,
  claims: Record<string, unknown> = {},
  opts: ToVerifiedTokenOptions = {},
): KitVerifiedToken {
  const { clientId, scopes, tenantClaim, ...mintOpts } = opts;
  const token = issuer.mint(claims, mintOpts);
  const { payload } = decodeJwt(token);
  const verified: KitVerifiedToken = {
    token,
    clientId: clientId ?? firstString(payload.client_id, payload.azp) ?? '',
    scopes: scopes ? [...scopes] : scopesOf(payload),
    extra: {
      iss: payload.iss,
      sub: payload.sub,
      act: payload.act,
      aud: payload.aud,
      claims: Object.freeze({ ...payload }),
    },
  };
  if (typeof payload.exp === 'number') verified.expiresAt = payload.exp;
  const audience = singleUrlAudience(payload.aud);
  if (audience !== undefined) verified.resource = new URL(audience);
  if (tenantClaim !== undefined) verified.extra.tenant = payload[tenantClaim];
  return verified;
}
