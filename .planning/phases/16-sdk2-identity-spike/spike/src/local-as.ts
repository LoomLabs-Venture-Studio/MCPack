/**
 * Local-only OAuth 2.1 authorization server for the Q5 token-renewal test
 * (16-THRESHOLDS.md §2.4). It runs on the test server's own origin, stands in
 * for a deployment's identity provider, and is never part of MCPack (D6).
 *
 * - Protected resource metadata (RFC 9728) and AS metadata (RFC 8414)
 * - Dynamic client registration (RFC 7591). CIMD-style URL client_ids are
 *   accepted only with loopback redirect URIs and are NOT fetched (no outbound calls)
 * - Authorization code + PKCE S256, auto-approved for one local test user
 *   (no login page), with `iss` in the response (RFC 9207)
 * - Short-lived ES256 access tokens (default 120 s), audience = the MCP resource
 * - Refresh tokens, rotated on every use; reuse of a rotated token revokes the family
 *
 * Every event is logged so renewal can be scored from the server log.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { TestIssuer, JwksVerifier } from './local-oauth.ts';

export interface LocalAuthOptions {
  origin: string;              // e.g. http://127.0.0.1:3916
  resource: string;            // e.g. http://127.0.0.1:3916/mcp
  accessTtlSeconds?: number;
  user?: string;
  log: (e: Record<string, unknown>) => void;
}

interface Client { client_id: string; redirect_uris: string[]; client_name?: string }
interface Code { clientId: string; redirectUri: string; challenge: string; resource: string; scope: string; exp: number }
interface Refresh { clientId: string; resource: string; scope: string; family: string; used: boolean }

const isLoopback = (u: string) => { try { const h = new URL(u).hostname; return h === '127.0.0.1' || h === 'localhost' || h === '[::1]'; } catch { return false; } };

export function createLocalAuth(opts: LocalAuthOptions) {
  const issuer = new TestIssuer(opts.origin);
  const verifier = new JwksVerifier({ issuer: issuer.issuer, fetchJwks: async () => issuer.jwks(), minRefetchIntervalSeconds: 5 });
  const ttl = opts.accessTtlSeconds ?? 120;
  const user = opts.user ?? 'user:board';
  const clients = new Map<string, Client>();
  const codes = new Map<string, Code>();
  const refreshes = new Map<string, Refresh>();
  const revokedFamilies = new Set<string>();
  const prmPath = `/.well-known/oauth-protected-resource${new URL(opts.resource).pathname}`;
  const metadataUrl = `${opts.origin}${prmPath}`;

  const json = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  const body = async (req: IncomingMessage): Promise<Record<string, string>> => {
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    if ((req.headers['content-type'] ?? '').includes('application/json')) return JSON.parse(raw || '{}');
    return Object.fromEntries(new URLSearchParams(raw));
  };
  const mintTokens = (clientId: string, resource: string, scope: string, family: string) => {
    const access = issuer.mint({ sub: user, client_id: clientId, aud: resource, scope }, { ttlSeconds: ttl });
    const refresh = `rt_${randomBytes(24).toString('base64url')}`;
    refreshes.set(refresh, { clientId, resource, scope, family, used: false });
    return { access_token: access, token_type: 'Bearer', expires_in: ttl, refresh_token: refresh, scope };
  };

  /** Returns true if the request was an auth endpoint and has been answered. */
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', opts.origin);
    const p = url.pathname;
    if (req.method === 'GET' && (p === prmPath || p === '/.well-known/oauth-protected-resource')) {
      json(res, 200, { resource: opts.resource, authorization_servers: [issuer.issuer], scopes_supported: ['mcp'], bearer_methods_supported: ['header'] });
      return true;
    }
    if (req.method === 'GET' && (p === '/.well-known/oauth-authorization-server' || p === '/.well-known/openid-configuration')) {
      json(res, 200, {
        issuer: issuer.issuer, authorization_endpoint: `${opts.origin}/authorize`, token_endpoint: `${opts.origin}/token`,
        registration_endpoint: `${opts.origin}/register`, jwks_uri: `${opts.origin}/jwks`, scopes_supported: ['mcp'],
        response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
        authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: true,
      });
      return true;
    }
    if (req.method === 'GET' && p === '/jwks') { json(res, 200, issuer.jwks()); return true; }
    if (req.method === 'POST' && p === '/register') {
      const b: any = await body(req);
      const uris: string[] = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
      if (!uris.length) { json(res, 400, { error: 'invalid_redirect_uri' }); return true; }
      const c: Client = { client_id: `cl_${randomBytes(12).toString('base64url')}`, redirect_uris: uris, client_name: b.client_name };
      clients.set(c.client_id, c);
      opts.log({ event: 'oauth', step: 'register', clientName: c.client_name ?? null, redirectUris: uris });
      json(res, 201, { ...c, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] });
      return true;
    }
    if (req.method === 'GET' && p === '/authorize') {
      const q = url.searchParams;
      const clientId = q.get('client_id') ?? '';
      const redirectUri = q.get('redirect_uri') ?? '';
      const known = clients.get(clientId);
      const cimd = !known && /^https:\/\//.test(clientId) && isLoopback(redirectUri);
      if ((!known && !cimd) || (known && !known.redirect_uris.includes(redirectUri))) { json(res, 400, { error: 'invalid_request', error_description: 'unknown client or redirect_uri' }); return true; }
      if (q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) { json(res, 400, { error: 'invalid_request', error_description: 'PKCE S256 required' }); return true; }
      const resource = q.get('resource') ?? opts.resource;
      const code = `ac_${randomBytes(18).toString('base64url')}`;
      codes.set(code, { clientId, redirectUri, challenge: q.get('code_challenge')!, resource, scope: q.get('scope') ?? 'mcp', exp: Date.now() + 120_000 });
      const to = new URL(redirectUri);
      to.searchParams.set('code', code);
      if (q.get('state')) to.searchParams.set('state', q.get('state')!);
      to.searchParams.set('iss', issuer.issuer);
      opts.log({ event: 'oauth', step: 'authorize', clientKind: cimd ? 'cimd-url' : 'registered', resource });
      res.writeHead(302, { location: to.href }); res.end();
      return true;
    }
    if (req.method === 'POST' && p === '/token') {
      const b = await body(req);
      if (b.grant_type === 'authorization_code') {
        const c = codes.get(b.code ?? ''); codes.delete(b.code ?? '');
        const ok = c && c.exp > Date.now() && c.clientId === b.client_id && c.redirectUri === b.redirect_uri
          && createHash('sha256').update(b.code_verifier ?? '').digest('base64url') === c.challenge;
        if (!ok) { opts.log({ event: 'oauth', step: 'token', grant: 'authorization_code', ok: false }); json(res, 400, { error: 'invalid_grant' }); return true; }
        const t = mintTokens(c!.clientId, b.resource ?? c!.resource, c!.scope, `fam_${randomBytes(8).toString('hex')}`);
        opts.log({ event: 'oauth', step: 'token', grant: 'authorization_code', ok: true, expiresIn: ttl });
        json(res, 200, t);
        return true;
      }
      if (b.grant_type === 'refresh_token') {
        const r = refreshes.get(b.refresh_token ?? '');
        if (!r || revokedFamilies.has(r.family)) { opts.log({ event: 'oauth', step: 'token', grant: 'refresh_token', ok: false, reason: 'unknown or revoked' }); json(res, 400, { error: 'invalid_grant' }); return true; }
        if (r.used) { revokedFamilies.add(r.family); opts.log({ event: 'oauth', step: 'token', grant: 'refresh_token', ok: false, reason: 'reuse detected, family revoked' }); json(res, 400, { error: 'invalid_grant' }); return true; }
        r.used = true;
        const t = mintTokens(r.clientId, b.resource ?? r.resource, r.scope, r.family);
        opts.log({ event: 'oauth', step: 'token', grant: 'refresh_token', ok: true, expiresIn: ttl });
        json(res, 200, t);
        return true;
      }
      json(res, 400, { error: 'unsupported_grant_type' });
      return true;
    }
    return false;
  }

  return { handle, verifier, metadataUrl, issuer };
}
