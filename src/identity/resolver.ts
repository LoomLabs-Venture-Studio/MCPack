/**
 * The identity hook (D-17-17, D-17-21): one runtime serves the agent-facing
 * MCP endpoint and the approver endpoint, each with its own audience.
 *
 * Identity comes only from a verified bearer token or, on stdio, from the
 * configured static principal (R-21). Nothing from the protocol handshake or
 * any transport identifier is ever read. Over HTTP, a request without a token
 * has no identity.
 *
 * Every refusal from `authenticate` is MCPack's own
 * `OAuthError(InvalidToken, 'The access token is invalid.')`, whatever failed
 * (a missing header, the verifier, the mapping, a PersonResolver, a custom
 * resolver, a lone surrogate in the principal), so the HTTP answer is always a
 * 401 and never a 500 (research Pitfall 6). The failure's own text is never
 * passed on.
 *
 * @since v2.0 (Phase 17)
 */
import {
  OAuthError,
  OAuthErrorCode,
  getOAuthProtectedResourceMetadataUrl,
  verifyBearerToken,
} from '@modelcontextprotocol/server';
import { hasLoneSurrogate } from '../canonical.js';
import type { IdentityResolver, Principal, VerifiedToken } from '../contracts.js';
import { resolveGateMode } from './config.js';
import type { IdentitySnapshot, StaticPrincipalConfig } from './config.js';
import { mapVerifiedToken } from './principal.js';
import { assertStaticAllowed, createStaticPrincipal } from './static.js';

// ─── Public API ───

/**
 * The identity hook built from an identity snapshot.
 *
 * @since v2.0 (Phase 17)
 */
export interface IdentityRuntime {
  /**
   * The IdentityResolver: a verified token is mapped (by `identity.resolver`
   * when configured, else by the default mapping); without a token, only
   * stdio at the mcp endpoint resolves, to the static principal. Returns null
   * to refuse, also for a principal with a lone (unpaired) UTF-16 surrogate
   * in any of its strings, whoever resolved it.
   */
  resolve: IdentityResolver;
  /**
   * Verify `authorization` (`Bearer <token>`) against `endpoint`'s own
   * audience and resolve it. Rejects with OAuthError(InvalidToken) and one
   * fixed text on every failure.
   */
  authenticate(endpoint: 'mcp' | 'approver', authorization: string | undefined): Promise<Principal>;
  /** The RFC 9728 metadata URL of the endpoint's resource, or undefined when it has none. */
  resourceMetadataUrl(endpoint: 'mcp' | 'approver'): string | undefined;
  readonly staticPrincipal: Principal | undefined;
  staticRole: string | undefined;
}

/**
 * Build the identity hook. The static principal comes from
 * `opts.staticConfig`, else `identity.static`, and is built and validated
 * here. The returned runtime is frozen.
 *
 * @since v2.0 (Phase 17)
 */
export function createIdentityRuntime(
  identity: IdentitySnapshot,
  opts: { mode: 'enforce'; staticConfig?: StaticPrincipalConfig },
): IdentityRuntime {
  const mode = resolveGateMode(own(opts, 'mode'));
  const configured = own(opts, 'staticConfig') ?? identity.static;
  const staticPrincipal = configured === undefined ? undefined : createStaticPrincipal(configured as StaticPrincipalConfig);
  const staticRole = staticPrincipal === undefined ? undefined : (own(configured as object, 'role') as string);

  const metadataUrls: Readonly<Record<'mcp' | 'approver', string | undefined>> = Object.freeze({
    mcp: metadataUrlOf(identity, 'mcp'),
    approver: metadataUrlOf(identity, 'approver'),
  });

  /** The default IdentityResolver: map a verified token, or give the static principal on stdio. */
  const defaultResolve: IdentityResolver = (input) => {
    if (input.token !== undefined) return mapVerifiedToken(input.token, input.endpoint, identity);
    if (input.transport === 'stdio' && input.endpoint === 'mcp' && staticPrincipal !== undefined) return staticPrincipal;
    return null;
  };
  const resolveWith: IdentityResolver = identity.resolver ?? defaultResolve;

  const resolve: IdentityResolver = async (input) => {
    if (!isObject(input)) return null;
    const transport = own(input, 'transport');
    const endpoint = own(input, 'endpoint');
    const token = own(input, 'token');
    if ((transport !== 'stdio' && transport !== 'http') || !isEndpoint(endpoint)) return null;
    // R-21: over HTTP, identity comes only from a verified token.
    if (transport === 'http' && token === undefined) return null;

    let principal: unknown;
    try {
      principal = await resolveWith(
        token === undefined ? { transport, endpoint } : { transport, endpoint, token: token as VerifiedToken },
      );
    } catch {
      return null;
    }
    if (!isUsablePrincipal(principal)) return null;
    // Its strings go into evidence records, which canonical JSON (RFC 8785) must encode (19-FIX-identity-surrogates).
    if (carriesLoneSurrogate(principal)) return null;
    if (principal.kind === 'static') {
      // D-17-18: never at the approver endpoint, never over HTTP in enforce mode.
      try {
        assertStaticAllowed({ transport, endpoint, mode, allowStaticOverHttp: identity.allowStaticOverHttp });
      } catch {
        return null;
      }
    }
    return principal;
  };

  const authenticate = async (endpoint: 'mcp' | 'approver', authorization: string | undefined): Promise<Principal> => {
    try {
      if (!isEndpoint(endpoint)) throw invalidToken();
      const resource = own(identity.resources, endpoint);
      const verifier = identity.verifier;
      if (typeof resource !== 'string' || verifier === undefined) throw invalidToken();
      const token = await verifyBearerToken(authorization, {
        verifier,
        expectedResource: new URL(resource),
        resourceMetadataUrl: metadataUrls[endpoint],
      });
      const principal = await resolve({ transport: 'http', endpoint, token });
      if (principal === null) throw invalidToken();
      return principal;
    } catch {
      throw invalidToken();
    }
  };

  const runtime: IdentityRuntime = {
    resolve,
    authenticate,
    resourceMetadataUrl: (endpoint) => (isEndpoint(endpoint) ? metadataUrls[endpoint] : undefined),
    staticPrincipal,
    staticRole,
  };
  return Object.freeze(runtime);
}

// ─── Internal ───

/** The one text of every refusal: no detail of what failed reaches the caller. */
const INVALID_TOKEN_TEXT = 'The access token is invalid.';

function invalidToken(): OAuthError {
  return new OAuthError(OAuthErrorCode.InvalidToken, INVALID_TOKEN_TEXT);
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(source: object, key: string): unknown {
  return Object.hasOwn(source, key) ? (source as Record<string, unknown>)[key] : undefined;
}

function isEndpoint(value: unknown): value is 'mcp' | 'approver' {
  return value === 'mcp' || value === 'approver';
}

/** A string with a lone (unpaired) UTF-16 surrogate; anything else is not one. */
function isLone(value: unknown): boolean {
  return typeof value === 'string' && hasLoneSurrogate(value);
}

/** The principal's own string fields. */
const PRINCIPAL_STRINGS: readonly string[] = ['issuer', 'subject', 'clientId', 'tenant', 'budgetKey', 'userKey'];

/**
 * Whether any string a principal carries holds a lone (unpaired) UTF-16
 * surrogate: the issuer, subject, client ID, tenant, budgetKey and userKey;
 * each delegation hop's subject and issuer; each scope; and each allowlisted
 * claim's name and string value. Own properties only. It runs for every
 * principal; the default mapping refuses these at the token already, so what
 * it adds is a custom `identity.resolver`'s principal, otherwise checked only
 * for shape.
 */
function carriesLoneSurrogate(principal: Principal): boolean {
  for (const key of PRINCIPAL_STRINGS) {
    if (isLone(own(principal, key))) return true;
  }
  // isUsablePrincipal has checked that both lists are own arrays; each slot is read as an own property.
  const delegation = own(principal, 'delegation') as readonly unknown[];
  for (let i = 0; i < delegation.length; i += 1) {
    const hop = own(delegation, `${i}`);
    if (isLone(hop) || (isObject(hop) && (isLone(own(hop, 'subject')) || isLone(own(hop, 'issuer'))))) return true;
  }
  const scopes = own(principal, 'scopes') as readonly unknown[];
  for (let i = 0; i < scopes.length; i += 1) {
    if (isLone(own(scopes, `${i}`))) return true;
  }
  const claims = own(principal, 'claims');
  if (!isObject(claims)) return false;
  for (const name of Object.keys(claims)) {
    if (isLone(name) || isLone(own(claims, name))) return true;
  }
  return false;
}

function metadataUrlOf(identity: IdentitySnapshot, endpoint: 'mcp' | 'approver'): string | undefined {
  const resource = own(identity.resources, endpoint);
  return typeof resource === 'string' ? getOAuthProtectedResourceMetadataUrl(new URL(resource)) : undefined;
}

/**
 * What a resolver may hand on: a frozen principal of kind 'verified' or
 * 'static' with non-empty issuer, subject, budgetKey and userKey, and array
 * delegation and scopes, all own properties. Anything else, from a custom
 * resolver, is refused. The gate applies the same check to every caller.
 *
 * @since v2.0 (Phase 17)
 */
export function isUsablePrincipal(value: unknown): value is Principal {
  if (!isObject(value) || !Object.isFrozen(value)) return false;
  const kind = own(value, 'kind');
  if (kind !== 'verified' && kind !== 'static') return false;
  for (const key of ['issuer', 'subject', 'budgetKey', 'userKey']) {
    const field = own(value, key);
    if (typeof field !== 'string' || field === '') return false;
  }
  return Array.isArray(own(value, 'delegation')) && Array.isArray(own(value, 'scopes'));
}
