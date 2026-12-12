/**
 * Identity limits (Q4g; contracts draft §7): the one check a principal passes
 * before MCPack uses it.
 *
 * A principal from outside (a custom `identity.resolver`, a caller of
 * `createGate` or `handle.approvals`, the approver endpoint) is handled in
 * three steps, in this order:
 * 1. copy its own data fields, each read once; unknown fields are dropped;
 * 2. check the copy against every identity limit in `PERSISTED_LIMITS`;
 * 3. deep-freeze the copy, and use only the copy.
 *
 * A principal over a limit is refused, never cut down. MCPack's own principals
 * (the token mapping's and the static principal) go through the same check
 * when they are made. Every principal this module returns is kept in a
 * `WeakSet`, so it passes again without a copy: that is the only cache. Any
 * other object, frozen or not, is copied and checked each time it enters, so
 * one that changes afterwards can't pass once and change later.
 *
 * @since v2.0 (Phase 20)
 */
import { hasLoneSurrogate } from '../canonical.js';
import { PERSISTED_LIMITS } from '../contracts.js';
import type { DelegationHop, Principal } from '../contracts.js';

// ─── Internal API ───

/**
 * Admit a principal: the same object when MCPack made or already admitted it,
 * else a checked, deep-frozen copy of its own fields, or undefined to refuse.
 *
 * The input need not be frozen (20-RV-2): only the copy is used, and only the
 * copy is cached, so an input changed after it was admitted is checked again
 * when it enters again.
 *
 * Refused, as an unusable principal is: anything but an object, a `kind`
 * other than `verified` or `static`, a missing or empty issuer, subject,
 * quotaKey or userKey, `scopes` or `delegation` that isn't an array of own
 * elements without holes, a malformed hop, claim or `tokenExpiresAt`, a value
 * of the wrong type, a lone (unpaired) UTF-16 surrogate in any string, or a
 * value whose read throws (a getter or a Proxy trap, or a revoked Proxy at
 * any level). Nothing is ever thrown.
 * Refused as over a limit (and `onOverLimit` is called once): a byte or count
 * limit of §7 exceeded (`issuerBytes`, `subjectBytes`, `tenantBytes`, 256
 * bytes of client ID, `principalKeyBytes`, `principalScopes`, `scopeBytes`,
 * `principalScopesBytes`, `delegationHops`, 256 bytes of hop subject or
 * issuer, `principalClaims`, `claimNameBytes`, 256 bytes of claim value).
 *
 * @since v2.0 (Phase 20)
 */
export function admitPrincipal(value: unknown, onOverLimit?: () => void): Principal | undefined {
  // `typeof` and the WeakSet lookup read nothing of the value; everything else is read under the `try`.
  if (typeof value !== 'object' || value === null) return undefined;
  if (ADMITTED.has(value)) return value as Principal;
  let result: Principal | Refusal;
  try {
    // Even `Array.isArray` throws on a revoked Proxy (20-RV-5).
    if (Array.isArray(value)) return undefined;
    result = copyAndCheck(value);
  } catch {
    // A getter or a Proxy trap that throws, or a revoked Proxy: a principal that can't be read is no principal.
    return undefined;
  }
  if (result === OVER_LIMIT) {
    onOverLimit?.();
    return undefined;
  }
  if (result === UNUSABLE) return undefined;
  ADMITTED.add(result);
  return result;
}

/**
 * Whether MCPack made or admitted `value` (it is in the `WeakSet`): the only
 * principals the gate and the approvals may use after entry.
 *
 * @since v2.0 (Phase 20)
 */
export function isAdmittedPrincipal(value: unknown): value is Principal {
  // Only MCPack's own copies are in the set, never an array: nothing of `value` is read (a revoked Proxy can't be).
  return typeof value === 'object' && value !== null && ADMITTED.has(value);
}

/**
 * The three scope limits on a list of scope strings: at most
 * `principalScopes` scopes, each at most `scopeBytes` UTF-8 bytes, and at
 * most `principalScopesBytes` bytes of `JSON.stringify(scopes)`, brackets,
 * quotes, commas and escapes included. The token mapping applies them before
 * anything else reads the token's scopes.
 *
 * @since v2.0 (Phase 20)
 */
export function scopesWithinLimits(scopes: readonly string[]): boolean {
  if (scopes.length > PERSISTED_LIMITS.principalScopes) return false;
  for (const scope of scopes) if (utf8Bytes(scope) > PERSISTED_LIMITS.scopeBytes) return false;
  return utf8Bytes(JSON.stringify(scopes)) <= PERSISTED_LIMITS.principalScopesBytes;
}

/**
 * Where a principal from outside came from, as the operator line names it.
 *
 * @since v2.0 (Phase 20)
 */
export type PrincipalSource = 'the identity resolver' | 'a caller of handle.approvals' | 'a caller of createGate';

/**
 * The operator line for a principal over the limits, at most once per
 * process for each source (three at most, so the set is bounded). It names
 * the source only, never a value from the principal.
 *
 * @since v2.0 (Phase 20)
 */
export function warnOverLimitOnce(source: PrincipalSource): void {
  if (WARNED.has(source)) return;
  WARNED.add(source);
  console.warn(`MCPack: ${source} gave a principal over MCPack's identity limits; it was refused.`);
}

// ─── Internal ───

/** Every principal MCPack made or admitted: deep-frozen, checked, used as it is. */
const ADMITTED = new WeakSet<object>();

/** The sources whose operator line was printed in this process. */
const WARNED = new Set<PrincipalSource>();

/** The byte limit on a subject, a client ID, a hop's subject and issuer, and a claim's string value. */
const VALUE_BYTES = PERSISTED_LIMITS.subjectBytes;

const UNUSABLE = Symbol('unusable');
const OVER_LIMIT = Symbol('over limit');
type Refusal = typeof UNUSABLE | typeof OVER_LIMIT;

/** A non-null object that is not an array. */
function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An own property, read once, or undefined: an inherited value is never read. */
function own(source: object, key: string): unknown {
  return Object.hasOwn(source, key) ? (source as Record<string, unknown>)[key] : undefined;
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/**
 * A string of at most `maxBytes` UTF-8 bytes with no lone surrogate, non-empty
 * when `nonEmpty`: the string, or why it is refused.
 */
function text(value: unknown, maxBytes: number, nonEmpty: boolean): string | Refusal {
  if (typeof value !== 'string' || (nonEmpty && value === '') || hasLoneSurrogate(value)) return UNUSABLE;
  return utf8Bytes(value) > maxBytes ? OVER_LIMIT : value;
}

/** An optional string field: absent (undefined), or as {@link text}. */
function optionalText(value: unknown, maxBytes: number, nonEmpty: boolean): string | undefined | Refusal {
  return value === undefined ? undefined : text(value, maxBytes, nonEmpty);
}

/**
 * An array's own elements, each read once, or why it is refused: not an
 * array, more than `max` elements (checked before any element is read), or a
 * hole.
 */
function ownElements(value: unknown, max: number): unknown[] | Refusal {
  if (!Array.isArray(value)) return UNUSABLE;
  const length = value.length;
  if (length > max) return OVER_LIMIT;
  const items: unknown[] = [];
  for (let i = 0; i < length; i += 1) {
    if (!Object.hasOwn(value, i)) return UNUSABLE;
    items.push(value[i]);
  }
  return items;
}

function isRefusal(value: unknown): value is Refusal {
  return value === UNUSABLE || value === OVER_LIMIT;
}

/** The scopes: own strings, no holes, within the three scope limits; a frozen copy. */
function readScopes(value: unknown): readonly string[] | Refusal {
  const items = ownElements(value, PERSISTED_LIMITS.principalScopes);
  if (isRefusal(items)) return items;
  const scopes: string[] = [];
  for (const item of items) {
    const scope = text(item, PERSISTED_LIMITS.scopeBytes, false);
    if (isRefusal(scope)) return scope;
    scopes.push(scope);
  }
  if (utf8Bytes(JSON.stringify(scopes)) > PERSISTED_LIMITS.principalScopesBytes) return OVER_LIMIT;
  return Object.freeze(scopes);
}

/** The delegation chain: at most `delegationHops` hop objects `{ subject, issuer? }`; a frozen copy of frozen hops. */
function readDelegation(value: unknown): readonly DelegationHop[] | Refusal {
  const items = ownElements(value, PERSISTED_LIMITS.delegationHops);
  if (isRefusal(items)) return items;
  const hops: DelegationHop[] = [];
  for (const item of items) {
    if (!isObject(item)) return UNUSABLE;
    const subject = text(own(item, 'subject'), VALUE_BYTES, true);
    if (isRefusal(subject)) return subject;
    const issuer = optionalText(own(item, 'issuer'), VALUE_BYTES, true);
    if (isRefusal(issuer)) return issuer;
    hops.push(Object.freeze(issuer === undefined ? { subject } : { subject, issuer }));
  }
  return Object.freeze(hops);
}

/**
 * The claims: at most `principalClaims` own enumerable names of at most
 * `claimNameBytes` each, with string (at most 256 bytes), finite number or
 * boolean values; a frozen copy with no prototype. Canonical JSON can't hold
 * `NaN` or `Infinity`.
 */
function readClaims(value: unknown): Readonly<Record<string, string | number | boolean>> | Refusal {
  if (!isObject(value)) return UNUSABLE;
  const names = Object.keys(value);
  if (names.length > PERSISTED_LIMITS.principalClaims) return OVER_LIMIT;
  const claims: Record<string, string | number | boolean> = Object.create(null);
  for (const name of names) {
    const checkedName = text(name, PERSISTED_LIMITS.claimNameBytes, false);
    if (isRefusal(checkedName)) return checkedName;
    const claim = own(value, name);
    if (typeof claim === 'string') {
      const checked = text(claim, VALUE_BYTES, false);
      if (isRefusal(checked)) return checked;
      claims[name] = checked;
    } else if (typeof claim === 'boolean' || (typeof claim === 'number' && Number.isFinite(claim))) {
      claims[name] = claim;
    } else {
      return UNUSABLE;
    }
  }
  return Object.freeze(claims);
}

/**
 * Copy `source`'s own data fields, each read once, check the copy against
 * every identity limit, and freeze it. The first field that fails decides why.
 */
function copyAndCheck(source: object): Principal | Refusal {
  const kind = own(source, 'kind');
  if (kind !== 'verified' && kind !== 'static') return UNUSABLE;
  const issuer = text(own(source, 'issuer'), PERSISTED_LIMITS.issuerBytes, true);
  if (isRefusal(issuer)) return issuer;
  const subject = text(own(source, 'subject'), PERSISTED_LIMITS.subjectBytes, true);
  if (isRefusal(subject)) return subject;
  const clientId = optionalText(own(source, 'clientId'), VALUE_BYTES, false);
  if (isRefusal(clientId)) return clientId;
  const tenant = optionalText(own(source, 'tenant'), PERSISTED_LIMITS.tenantBytes, false);
  if (isRefusal(tenant)) return tenant;
  const delegation = readDelegation(own(source, 'delegation'));
  if (isRefusal(delegation)) return delegation;
  const scopes = readScopes(own(source, 'scopes'));
  if (isRefusal(scopes)) return scopes;
  const quotaKey = text(own(source, 'quotaKey'), PERSISTED_LIMITS.principalKeyBytes, true);
  if (isRefusal(quotaKey)) return quotaKey;
  const userKey = text(own(source, 'userKey'), PERSISTED_LIMITS.principalKeyBytes, true);
  if (isRefusal(userKey)) return userKey;
  const tokenExpiresAt = own(source, 'tokenExpiresAt');
  if (tokenExpiresAt !== undefined && !(typeof tokenExpiresAt === 'number' && Number.isFinite(tokenExpiresAt))) return UNUSABLE;
  const rawClaims = own(source, 'claims');
  const claims = rawClaims === undefined ? undefined : readClaims(rawClaims);
  if (isRefusal(claims)) return claims;

  const principal: Principal = {
    kind,
    issuer,
    subject,
    ...(clientId !== undefined ? { clientId } : {}),
    ...(tenant !== undefined ? { tenant } : {}),
    delegation,
    scopes,
    quotaKey,
    userKey,
    ...(tokenExpiresAt !== undefined ? { tokenExpiresAt } : {}),
    ...(claims !== undefined ? { claims } : {}),
  };
  return Object.freeze(principal);
}
