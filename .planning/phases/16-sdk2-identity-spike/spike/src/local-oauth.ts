/**
 * Local-only OAuth test kit: generated ES256 keys, a local JWKS, a JWT signer
 * and a strict OAuthTokenVerifier. node:crypto only, no third-party JOSE
 * library and no real identity provider. Keys live in memory for the life of
 * the process. Nothing here is a credential.
 *
 * The verifier is what an MCPack OIDC/JWKS adapter would provide (D6: MCPack
 * verifies, never issues). The signer stands in for an external issuer.
 */
import { generateKeyPairSync, createPublicKey, sign, verify, randomUUID } from 'node:crypto';
import type { KeyObject, JsonWebKey } from 'node:crypto';
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import type { AuthInfo, OAuthTokenVerifier } from '@modelcontextprotocol/server';

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const fromB64uJson = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

export interface Jwk extends JsonWebKey { kid: string; alg: 'ES256'; use: 'sig' }

/** A test issuer: holds private keys, publishes a JWKS, mints tokens. */
export class TestIssuer {
  readonly issuer: string;
  private keys = new Map<string, { priv: KeyObject; jwk: Jwk }>();
  activeKid = '';

  constructor(issuer = 'https://issuer.test.invalid') {
    this.issuer = issuer;
    this.rotate();
  }

  /** Add a new signing key and make it active. Old keys stay published until retired. */
  rotate(): string {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const kid = `k-${randomUUID().slice(0, 8)}`;
    const jwk = { ...(publicKey.export({ format: 'jwk' }) as JsonWebKey), kid, alg: 'ES256', use: 'sig' } as Jwk;
    this.keys.set(kid, { priv: privateKey, jwk });
    this.activeKid = kid;
    return kid;
  }

  retire(kid: string): void { this.keys.delete(kid); }

  jwks(): { keys: Jwk[] } { return { keys: [...this.keys.values()].map((k) => k.jwk) }; }

  mint(claims: Record<string, unknown>, opts: { ttlSeconds?: number; kid?: string; header?: Record<string, unknown> } = {}): string {
    const kid = opts.kid ?? this.activeKid;
    const key = this.keys.get(kid);
    if (!key) throw new Error(`unknown kid ${kid}`);
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: 'ES256', typ: 'at+jwt', kid, ...opts.header };
    const payload = { iss: this.issuer, iat: now, nbf: now, exp: now + (opts.ttlSeconds ?? 300), jti: randomUUID(), ...claims };
    const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
    const sig = sign('sha256', Buffer.from(input), { key: key.priv, dsaEncoding: 'ieee-p1363' });
    return `${input}.${b64u(sig)}`;
  }

  /** Forge an unsigned or HS256 token for negative tests. */
  forge(alg: 'none' | 'HS256', claims: Record<string, unknown>): string {
    const now = Math.floor(Date.now() / 1000);
    const header = { alg, typ: 'at+jwt', kid: this.activeKid };
    const payload = { iss: this.issuer, iat: now, exp: now + 300, ...claims };
    return `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}.${alg === 'none' ? '' : b64u('forged')}`;
  }
}

export interface JwksVerifierOptions {
  issuer: string;
  /** Fetches the issuer's JWKS. In production: HTTPS GET of jwks_uri with caching. */
  fetchJwks: () => Promise<{ keys: Jwk[] }>;
  clockSkewSeconds?: number;
  /** Minimum seconds between JWKS refetches triggered by an unknown kid (refetch storm guard). */
  minRefetchIntervalSeconds?: number;
}

/**
 * OAuthTokenVerifier for JWT access tokens signed by a JWKS-publishing issuer.
 * Fills AuthInfo.resource from `aud` so the SDK's `expectedResource` check works,
 * and carries iss/sub/act/tenant in AuthInfo.extra for MCPack's principal mapping.
 */
export class JwksVerifier implements OAuthTokenVerifier {
  private cache = new Map<string, KeyObject>();
  private lastFetch = 0;
  fetchCount = 0;
  private readonly opts: JwksVerifierOptions;
  constructor(opts: JwksVerifierOptions) { this.opts = opts; }

  private async refresh(): Promise<void> {
    const set = await this.opts.fetchJwks();
    this.fetchCount++;
    this.lastFetch = Date.now();
    this.cache = new Map(set.keys.filter((k) => k.alg === 'ES256').map((k) => [k.kid, createPublicKey({ key: k, format: 'jwk' })]));
  }

  private async keyFor(kid: string): Promise<KeyObject | undefined> {
    if (!this.cache.has(kid)) {
      const minGap = (this.opts.minRefetchIntervalSeconds ?? 0) * 1000;
      if (this.lastFetch === 0 || Date.now() - this.lastFetch >= minGap) await this.refresh();
    }
    return this.cache.get(kid);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const invalid = (why: string) => new OAuthError(OAuthErrorCode.InvalidToken, why);
    const parts = token.split('.');
    if (parts.length !== 3) throw invalid('malformed token');
    let header: any; let payload: any;
    try { header = fromB64uJson(parts[0]!); payload = fromB64uJson(parts[1]!); } catch { throw invalid('malformed token'); }
    if (header.alg !== 'ES256') throw invalid('unsupported alg'); // rejects none / HS256 confusion
    if (typeof header.kid !== 'string') throw invalid('missing kid');
    const key = await this.keyFor(header.kid);
    if (!key) throw invalid('unknown signing key');
    const ok = verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(parts[2]!, 'base64url'));
    if (!ok) throw invalid('bad signature');
    const now = Math.floor(Date.now() / 1000);
    const skew = this.opts.clockSkewSeconds ?? 30;
    if (payload.iss !== this.opts.issuer) throw invalid('wrong issuer');
    if (typeof payload.exp !== 'number' || payload.exp + skew < now) throw invalid('expired');
    if (typeof payload.nbf === 'number' && payload.nbf - skew > now) throw invalid('not yet valid');
    const aud = Array.isArray(payload.aud) ? payload.aud[0] : payload.aud;
    return {
      token,
      clientId: String(payload.client_id ?? payload.azp ?? ''),
      scopes: typeof payload.scope === 'string' ? payload.scope.split(' ').filter(Boolean) : [],
      expiresAt: payload.exp,
      resource: typeof aud === 'string' ? new URL(aud) : undefined,
      extra: { iss: payload.iss, sub: payload.sub, act: payload.act, tenant: payload.tenant, jti: payload.jti },
    };
  }
}
