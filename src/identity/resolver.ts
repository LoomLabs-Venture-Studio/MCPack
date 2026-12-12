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
 * resolver, a principal that fails the identity check: over a limit of draft
 * §7, malformed, or with a lone surrogate), so the HTTP answer is always a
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
import type { IdentityResolver, Principal, VerifiedToken } from '../contracts.js';
import { resolveGateMode } from './config.js';
import type { IdentitySnapshot, StaticPrincipalConfig } from './config.js';
import { admitPrincipal, isAdmittedPrincipal, warnOverLimitOnce } from './limits.js';
import type { PrincipalSource } from './limits.js';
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
   * stdio at the mcp endpoint resolves, to the static principal. Whoever
   * resolved it, the principal goes through the identity check
   * (src/identity/limits.ts) and only the checked copy is handed on. Returns
   * null to refuse, also for a principal over a limit of draft §7, malformed,
   * or with a lone (unpaired) UTF-16 surrogate in any of its strings.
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

    let answer: unknown;
    try {
      answer = await resolveWith(
        token === undefined ? { transport, endpoint } : { transport, endpoint, token: token as VerifiedToken },
      );
    } catch {
      return null;
    }
    // Draft §7: copy, check, deep-freeze; from here on only the copy is used. MCPack's own principals (the default
    // mapping's, the static principal) pass as they are. Its strings go into evidence records, which canonical JSON
    // (RFC 8785) must encode, so a lone surrogate is refused too (19-FIX-identity-surrogates).
    const principal = admitPrincipal(answer, () => warnOverLimitOnce('the identity resolver'));
    if (principal === undefined) return null;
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

function metadataUrlOf(identity: IdentitySnapshot, endpoint: 'mcp' | 'approver'): string | undefined {
  const resource = own(identity.resources, endpoint);
  return typeof resource === 'string' ? getOAuthProtectedResourceMetadataUrl(new URL(resource)) : undefined;
}

/**
 * A principal MCPack made or admitted (draft §7): its token mapping's, the
 * static principal, or a checked copy of a principal from outside
 * (src/identity/limits.ts). The gate and the approvals take a principal from
 * outside through {@link principalAtEntry}, so the checks after entry (rule
 * AR, the refused-attempt records) can't accept an object that skipped the
 * identity check.
 *
 * @since v2.0 (Phase 17)
 */
export function isUsablePrincipal(value: unknown): value is Principal {
  return isAdmittedPrincipal(value);
}

/** What a principal that fails the identity check becomes at an entry point: frozen, empty, never admitted. */
const NOT_ADMITTED = Object.freeze(Object.create(null) as object) as Principal;

/**
 * A principal from outside at an entry point of the gate or the approvals
 * (draft §7, 20-07b): its checked, deep-frozen copy (a principal MCPack made
 * or admitted is returned as it is), or, when it fails the check, a
 * principal no check accepts, so the caller is answered exactly as for an
 * unusable principal. Over an identity limit, `source`'s operator line, once
 * per process.
 *
 * @since v2.0 (Phase 20)
 */
export function principalAtEntry(value: unknown, source: PrincipalSource): Principal {
  return admitPrincipal(value, () => warnOverLimitOnce(source)) ?? NOT_ADMITTED;
}
