import type { AuthInfo } from '@modelcontextprotocol/server';
import type { Principal } from '../contracts.js';

// ─── Token-free AuthInfo (D-17-19, D-17-34) ────────────────────────────────────
//
// The HTTP edge verifies the caller's token, then hands the SDK an `AuthInfo` that
// no longer holds it: `token` is a fixed marker and the verified, frozen `Principal`
// rides in `extra`. Nothing past the edge (the SDK, the server factory, a tool
// handler, the wrapped server or an upstream) can read the caller's token.

/**
 * Key under which the edge stores the verified `Principal` in `AuthInfo.extra`.
 *
 * @since v2.0 (Phase 17)
 */
export const PRINCIPAL_KEY = 'mcpack/principal';

/**
 * The fixed value of `AuthInfo.token` once the edge has removed the caller's token.
 *
 * @since v2.0 (Phase 17)
 */
export const REDACTED_TOKEN = 'mcpack:redacted';

/**
 * Builds the `AuthInfo` the HTTP edge passes to the SDK for a verified caller.
 *
 * `token` is {@link REDACTED_TOKEN}, `clientId`, `scopes` and `expiresAt` are copied
 * from the principal, and `extra` (frozen) holds only the principal under
 * {@link PRINCIPAL_KEY}. Nothing from the caller's token is copied.
 *
 * @since v2.0 (Phase 17)
 */
export function tokenFreeAuthInfo(principal: Principal): AuthInfo {
  const info: AuthInfo = {
    token: REDACTED_TOKEN,
    clientId: principal.clientId ?? '',
    scopes: [...principal.scopes],
    extra: Object.freeze({ [PRINCIPAL_KEY]: principal }),
  };
  if (principal.tokenExpiresAt !== undefined) info.expiresAt = principal.tokenExpiresAt;
  return info;
}

/** A frozen object whose `kind` is `'verified'` or `'static'`. */
function isFrozenPrincipal(value: unknown): value is Principal {
  if (typeof value !== 'object' || value === null || !Object.isFrozen(value)) return false;
  const kind = (value as { kind?: unknown }).kind;
  return kind === 'verified' || kind === 'static';
}

/**
 * Reads the principal back out of an `AuthInfo` the edge built.
 *
 * Returns `undefined` unless `token` is exactly {@link REDACTED_TOKEN} and
 * `extra` has an own {@link PRINCIPAL_KEY} property holding a frozen object of kind
 * `'verified'` or `'static'`. So an `AuthInfo` that still carries a real token, or
 * one that didn't come from the edge, never yields a principal.
 *
 * @since v2.0 (Phase 17)
 */
export function principalFromAuthInfo(info: AuthInfo | undefined): Principal | undefined {
  if (info === undefined || info.token !== REDACTED_TOKEN) return undefined;
  const extra = info.extra;
  if (typeof extra !== 'object' || extra === null || !Object.hasOwn(extra, PRINCIPAL_KEY)) return undefined;
  const value = extra[PRINCIPAL_KEY];
  return isFrozenPrincipal(value) ? value : undefined;
}
