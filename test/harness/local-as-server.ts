/**
 * A local OAuth 2.1 authorization server for tests and the board's FU-02 run
 * (plan 17-16; research Q7; D-17-30, D-17-39 item 6). Moved from the Phase 16
 * spike's `local-as.ts`.
 *
 * It runs as its own `node:http` server on its own origin: MCPack never hosts
 * an authorization server (D6). MCPack's HTTP edge serves the protected
 * resource metadata document that points here, so this server has no route
 * for it. It signs with an identity-kit `TestIssuer` whose issuer URL is this
 * server's origin (or `publicOrigin`), so OIDC discovery's exact issuer check
 * in `createOidcVerifier` holds.
 *
 * - Authorization server metadata (RFC 8414) and OIDC discovery, with
 *   `subject_types_supported`.
 * - Dynamic client registration (RFC 7591). Redirect URIs must be loopback
 *   URLs unless `publicOrigin` is set, when `https:` URLs are allowed too. A
 *   URL client ID (client ID metadata document) is accepted only with a
 *   loopback redirect URI, and is never fetched.
 * - Authorization code with PKCE S256 required, and `iss` in the redirect
 *   (RFC 9207). Auto-approved for one test user, or, with `passphrase`, behind
 *   a form whose passphrase works once (and locks after repeated wrong tries).
 * - Access tokens for the one configured audience only, carrying `sub`,
 *   `client_id`, `scope` and the configured person claim.
 * - Refresh tokens rotated on every use; reusing a rotated one revokes its
 *   whole family.
 *
 * Test-only: nothing under `src/` imports it, and no key or token is ever
 * stored outside this process. Events go to `opts.log` as structured objects
 * and never contain a token, code, refresh token, PKCE verifier or the
 * passphrase.
 *
 * @since v2.0 (Phase 17)
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { TestIssuer } from '../support/identity-kit.js';

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface LocalAuthServerOptions {
  /** The one audience (RFC 8707 resource) tokens are minted for: the MCP endpoint's URL. */
  audience: string;
  /** The person claim minted into every access token. Default `oid`. */
  personClaim?: string;
  /** Access token lifetime in seconds. Default 120. */
  accessTtlSeconds?: number;
  /** When set, `/authorize` asks for this passphrase in a form; it works once. */
  passphrase?: string;
  /** `subject_types_supported` in the discovery document. Default `['public']`. */
  subjectTypesSupported?: readonly string[];
  /** Listening port. Default 0 (any free port). */
  port?: number;
  /** Listening host. Default `127.0.0.1`. */
  host?: string;
  /** The public origin (`https://host[:port]`, no path) when the server sits behind a public URL. */
  publicOrigin?: string;
  /** Structured events: never tokens, codes or the passphrase. */
  log?: (event: Record<string, unknown>) => void;
  /** Milliseconds since the epoch, for token times and code expiry. Default `Date.now`. */
  now?: () => number;
}

export interface LocalAuthServer {
  /** Where the server is reached: `publicOrigin`, or `http://<host>:<port>`. */
  readonly origin: string;
  /** The issuer URL in tokens and metadata (the origin). */
  readonly issuer: string;
  /** Successful authorizations, code grants and refresh grants so far. */
  counts(): { authorize: number; tokenCode: number; tokenRefresh: number };
  /** Stops listening and drops open connections. Idempotent. */
  close(): Promise<void>;
}

interface Client {
  readonly clientId: string;
  readonly redirectUris: readonly string[];
}

interface AuthorizeRequest {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly challenge: string;
  readonly state: string | undefined;
  readonly scope: string;
  readonly cimd: boolean;
}

interface Code {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly challenge: string;
  readonly scope: string;
  readonly expiresAt: number;
}

interface Refresh {
  readonly clientId: string;
  readonly scope: string;
  readonly family: string;
  used: boolean;
}

// ─── Constants ─────────────────────────────────────────────────────────────────

const TEST_USER = 'user:board';
const TEST_PERSON = 'person:board';
const CODE_LIFETIME_MS = 120_000;
const MAX_BODY_BYTES = 64 * 1024;
/** Wrong passphrase attempts before `/authorize` refuses everyone. */
const MAX_PASSPHRASE_FAILURES = 10;
const PKCE = /^[A-Za-z0-9._~-]{43,128}$/;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);
const AUTHORIZE_PARAMS = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'];

// ─── Helpers ───────────────────────────────────────────────────────────────────

const id = (prefix: string, bytes: number): string => `${prefix}_${randomBytes(bytes).toString('base64url')}`;
const sha256 = (text: string): Buffer => createHash('sha256').update(text).digest();

function isLoopbackUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK_HOSTS.has(url.hostname);
}

function isHttpsUrl(value: string): boolean {
  return URL.canParse(value) && new URL(value).protocol === 'https:' && !value.includes('#');
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(text)),
    'cache-control': 'no-store',
  });
  res.end(text);
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { location, 'cache-control': 'no-store', 'content-length': '0' });
  res.end();
}

/** The body as JSON (object) or form fields, capped at `MAX_BODY_BYTES`; undefined if too large or malformed. */
async function readBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if ((req.headers['content-type'] ?? '').startsWith('application/json')) {
    try {
      const value: unknown = JSON.parse(text || '{}');
      return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }
  return Object.fromEntries(new URLSearchParams(text));
}

function field(body: Record<string, unknown>, name: string): string | undefined {
  const value = Object.hasOwn(body, name) ? body[name] : undefined;
  return typeof value === 'string' ? value : undefined;
}

/** `publicOrigin` must be an origin: http(s), no path, query or fragment. */
function readPublicOrigin(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:') || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    throw new Error(`startLocalAuthServer: publicOrigin must be an origin such as https://as.example.com, got ${JSON.stringify(value)}`);
  }
  return url.origin;
}

// ─── The server ────────────────────────────────────────────────────────────────

/** Starts a local authorization server (see the module comment). */
export async function startLocalAuthServer(opts: LocalAuthServerOptions): Promise<LocalAuthServer> {
  if (!URL.canParse(opts.audience)) throw new Error('startLocalAuthServer: audience must be an absolute URL');
  const audience = opts.audience;
  const personClaim = opts.personClaim ?? 'oid';
  const ttl = opts.accessTtlSeconds ?? 120;
  if (!Number.isSafeInteger(ttl) || ttl <= 0) throw new Error('startLocalAuthServer: accessTtlSeconds must be a positive integer');
  const subjectTypes = [...(opts.subjectTypesSupported ?? ['public'])];
  const host = opts.host ?? '127.0.0.1';
  const publicOrigin = readPublicOrigin(opts.publicOrigin);
  const log = opts.log ?? ((): void => {});
  const now = opts.now ?? Date.now;
  const passphraseDigest = opts.passphrase === undefined ? undefined : sha256(opts.passphrase);

  const clients = new Map<string, Client>();
  const codes = new Map<string, Code>();
  const refreshes = new Map<string, Refresh>();
  const revokedFamilies = new Set<string>();
  const counts = { authorize: 0, tokenCode: 0, tokenRefresh: 0 };
  let passphraseUsed = false;
  let passphraseFailures = 0;

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) json(res, 500, { error: 'server_error' });
      else res.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const origin = publicOrigin ?? `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
  const kit = new TestIssuer({ issuer: origin });
  const at = (): string => new Date(now()).toISOString();

  const metadata = {
    issuer: kit.issuer,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    registration_endpoint: `${origin}/register`,
    jwks_uri: `${origin}/jwks`,
    scopes_supported: ['mcp'],
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
    subject_types_supported: subjectTypes,
    id_token_signing_alg_values_supported: ['ES256'],
  };

  const redirectAllowed = (uri: string): boolean => isLoopbackUrl(uri) || (publicOrigin !== undefined && isHttpsUrl(uri));

  /** The checked authorization request, or an error description. */
  const readAuthorize = (params: (name: string) => string | undefined): AuthorizeRequest | { error: string; description: string } => {
    const clientId = params('client_id') ?? '';
    const redirectUri = params('redirect_uri') ?? '';
    const known = clients.get(clientId);
    const cimd = known === undefined && /^https:\/\//.test(clientId) && isLoopbackUrl(redirectUri);
    if ((known === undefined && !cimd) || (known !== undefined && !known.redirectUris.includes(redirectUri))) {
      return { error: 'invalid_request', description: 'unknown client or redirect_uri' };
    }
    const challenge = params('code_challenge') ?? '';
    if (params('response_type') !== 'code' || params('code_challenge_method') !== 'S256' || !PKCE.test(challenge)) {
      return { error: 'invalid_request', description: 'response_type code with PKCE S256 is required' };
    }
    const resource = params('resource');
    if (resource !== undefined && resource !== audience) return { error: 'invalid_target', description: 'unknown resource' };
    return { clientId, redirectUri, challenge, state: params('state'), scope: params('scope') ?? 'mcp', cimd };
  };

  const issueCode = (res: ServerResponse, request: AuthorizeRequest): void => {
    const code = id('ac', 18);
    codes.set(code, {
      clientId: request.clientId,
      redirectUri: request.redirectUri,
      challenge: request.challenge,
      scope: request.scope,
      expiresAt: now() + CODE_LIFETIME_MS,
    });
    counts.authorize += 1;
    log({ at: at(), event: 'oauth', step: 'authorize', ok: true, clientKind: request.cimd ? 'metadata-url' : 'registered' });
    const to = new URL(request.redirectUri);
    to.searchParams.set('code', code);
    if (request.state !== undefined) to.searchParams.set('state', request.state);
    to.searchParams.set('iss', kit.issuer);
    redirect(res, to.href);
  };

  const mintTokens = (clientId: string, scope: string, family: string): Record<string, unknown> => {
    const access = kit.mint(
      { sub: TEST_USER, client_id: clientId, scope, aud: audience, [personClaim]: TEST_PERSON },
      { nowSeconds: Math.floor(now() / 1000), ttlSeconds: ttl, omit: personClaim === 'oid' ? [] : ['oid'] },
    );
    const refresh = id('rt', 24);
    refreshes.set(refresh, { clientId, scope, family, used: false });
    return { access_token: access, token_type: 'Bearer', expires_in: ttl, refresh_token: refresh, scope };
  };

  /**
   * The passphrase form's CSP. Chromium applies `form-action` to the redirect that follows the
   * form POST, so the validated redirect_uri's origin is allowed as well as 'self' (W7-H1). Only
   * the parsed URL's origin is used; undefined if no safe http(s) origin can be derived.
   */
  const passphraseCsp = (redirectUri: string): string | undefined => {
    const target = URL.canParse(redirectUri) ? new URL(redirectUri) : undefined;
    if (!target || (target.protocol !== 'http:' && target.protocol !== 'https:')) return undefined;
    const allowed = target.origin;
    if (!/^https?:\/\/[A-Za-z0-9.\-[\]:]+$/.test(allowed)) return undefined;
    return `default-src 'none'; form-action 'self' ${allowed}; frame-ancestors 'none'`;
  };

  const passphraseForm = (res: ServerResponse, request: Record<string, string>, csp: string): void => {
    const hidden = AUTHORIZE_PARAMS.filter((name) => request[name] !== undefined)
      .map((name) => `<input type="hidden" name="${name}" value="${escapeHtml(request[name]!)}">`)
      .join('');
    const page =
      '<!doctype html><meta charset="utf-8"><title>MCPack FU-02 test sign-in</title>' +
      '<h1>MCPack FU-02 test sign-in</h1><p>Enter the one-time passphrase the operator gave you.</p>' +
      `<form method="post" action="/authorize">${hidden}` +
      '<label>Passphrase <input type="password" name="passphrase" autocomplete="off" autofocus></label> ' +
      '<button type="submit">Sign in</button></form>';
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': String(Buffer.byteLength(page)),
      'cache-control': 'no-store',
      'content-security-policy': csp,
      'x-frame-options': 'DENY',
    });
    res.end(page);
  };

  const refuseAuthorize = (res: ServerResponse, reason: string): void => {
    log({ at: at(), event: 'oauth', step: 'authorize', ok: false, reason });
    json(res, 403, { error: 'access_denied' });
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', origin);
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (method === 'GET' && (path === '/.well-known/oauth-authorization-server' || path === '/.well-known/openid-configuration')) {
      json(res, 200, metadata);
      return;
    }
    if (method === 'GET' && path === '/jwks') {
      json(res, 200, kit.jwks());
      return;
    }
    if (method === 'POST' && path === '/register') {
      const body = await readBody(req);
      const uris: unknown = body?.redirect_uris;
      if (!Array.isArray(uris) || uris.length === 0 || !uris.every((uri) => typeof uri === 'string' && redirectAllowed(uri))) {
        log({ at: at(), event: 'oauth', step: 'register', ok: false });
        json(res, 400, { error: 'invalid_redirect_uri' });
        return;
      }
      const client: Client = { clientId: id('cl', 12), redirectUris: [...(uris as string[])] };
      clients.set(client.clientId, client);
      log({ at: at(), event: 'oauth', step: 'register', ok: true });
      json(res, 201, {
        client_id: client.clientId,
        redirect_uris: client.redirectUris,
        ...(typeof body?.client_name === 'string' ? { client_name: body.client_name } : {}),
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      });
      return;
    }
    if (path === '/authorize' && (method === 'GET' || (method === 'POST' && passphraseDigest !== undefined))) {
      const form = method === 'POST' ? await readBody(req) : undefined;
      if (method === 'POST' && form === undefined) {
        json(res, 400, { error: 'invalid_request' });
        return;
      }
      const param = (name: string): string | undefined => (form === undefined ? url.searchParams.get(name) ?? undefined : field(form, name));
      const request = readAuthorize(param);
      if ('error' in request) {
        log({ at: at(), event: 'oauth', step: 'authorize', ok: false, reason: request.description });
        json(res, 400, { error: request.error, error_description: request.description });
        return;
      }
      if (passphraseDigest === undefined) {
        issueCode(res, request);
        return;
      }
      if (passphraseUsed) {
        refuseAuthorize(res, 'passphrase already used');
        return;
      }
      if (passphraseFailures >= MAX_PASSPHRASE_FAILURES) {
        refuseAuthorize(res, 'locked after repeated wrong passphrases');
        return;
      }
      if (form === undefined) {
        const csp = passphraseCsp(request.redirectUri);
        if (csp === undefined) {
          log({ at: at(), event: 'oauth', step: 'authorize', ok: false, reason: 'unknown client or redirect_uri' });
          json(res, 400, { error: 'invalid_request', error_description: 'unknown client or redirect_uri' });
          return;
        }
        const values: Record<string, string> = {};
        for (const name of AUTHORIZE_PARAMS) {
          const value = url.searchParams.get(name);
          if (value !== null) values[name] = value;
        }
        passphraseForm(res, values, csp);
        return;
      }
      const given = field(form, 'passphrase');
      if (given === undefined || !timingSafeEqual(sha256(given), passphraseDigest)) {
        passphraseFailures += 1;
        refuseAuthorize(res, given === undefined ? 'passphrase missing' : 'wrong passphrase');
        return;
      }
      passphraseUsed = true;
      issueCode(res, request);
      return;
    }
    if (method === 'POST' && path === '/token') {
      const body = await readBody(req);
      const grant = body === undefined ? undefined : field(body, 'grant_type');
      const resource = body === undefined ? undefined : field(body, 'resource');
      if (body === undefined || (resource !== undefined && resource !== audience)) {
        log({ at: at(), event: 'oauth', step: 'token', grant: grant ?? null, ok: false, reason: 'malformed request or unknown resource' });
        json(res, 400, { error: body === undefined ? 'invalid_request' : 'invalid_target' });
        return;
      }
      if (grant === 'authorization_code') {
        const code = field(body, 'code') ?? '';
        const entry = codes.get(code);
        codes.delete(code);
        const verifier = field(body, 'code_verifier') ?? '';
        const ok =
          entry !== undefined &&
          entry.expiresAt > now() &&
          entry.clientId === field(body, 'client_id') &&
          entry.redirectUri === field(body, 'redirect_uri') &&
          PKCE.test(verifier) &&
          createHash('sha256').update(verifier).digest('base64url') === entry.challenge;
        if (!ok) {
          log({ at: at(), event: 'oauth', step: 'token', grant, ok: false, reason: 'invalid code, client, redirect or verifier' });
          json(res, 400, { error: 'invalid_grant' });
          return;
        }
        counts.tokenCode += 1;
        log({ at: at(), event: 'oauth', step: 'token', grant, ok: true, expiresIn: ttl });
        json(res, 200, mintTokens(entry.clientId, entry.scope, id('fam', 8)));
        return;
      }
      if (grant === 'refresh_token') {
        const entry = refreshes.get(field(body, 'refresh_token') ?? '');
        if (entry === undefined || revokedFamilies.has(entry.family) || entry.clientId !== field(body, 'client_id')) {
          log({ at: at(), event: 'oauth', step: 'token', grant, ok: false, reason: 'unknown, revoked or foreign refresh token' });
          json(res, 400, { error: 'invalid_grant' });
          return;
        }
        if (entry.used) {
          revokedFamilies.add(entry.family);
          log({ at: at(), event: 'oauth', step: 'token', grant, ok: false, reason: 'reuse detected, family revoked' });
          json(res, 400, { error: 'invalid_grant' });
          return;
        }
        entry.used = true;
        counts.tokenRefresh += 1;
        log({ at: at(), event: 'oauth', step: 'token', grant, ok: true, expiresIn: ttl });
        json(res, 200, mintTokens(entry.clientId, entry.scope, entry.family));
        return;
      }
      log({ at: at(), event: 'oauth', step: 'token', grant: grant ?? null, ok: false, reason: 'unsupported grant type' });
      json(res, 400, { error: 'unsupported_grant_type' });
      return;
    }
    json(res, 404, { error: 'not_found' });
  }

  let closing: Promise<void> | undefined;
  return Object.freeze({
    origin,
    issuer: kit.issuer,
    counts: () => ({ ...counts }),
    close: (): Promise<void> => {
      closing ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      return closing;
    },
  });
}
