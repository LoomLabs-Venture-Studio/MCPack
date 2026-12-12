/**
 * Token → principal (D-17-14, D-17-15, D-17-16): turn a token the verifier
 * has already checked into the verified caller, or refuse it with `null`.
 *
 * The claims are signed by a trusted issuer, but their values and shapes are
 * still attacker-influenced, so nothing is coerced or truncated: a value of
 * the wrong type or size refuses the token (FU-18, the prototype's P-18
 * defects). Every string that enters the principal (subject, hop subject and
 * issuer, tenant label, person value, client ID, allowlisted claim value) is
 * capped at VALUE_BYTES (QA W3-L2), and it, or any scope, holding a lone
 * (unpaired) UTF-16 surrogate refuses the token (19-FIX-identity-surrogates):
 * these strings go into evidence records, and canonical JSON (RFC 8785) refuses
 * one. The principal is then held to every identity limit (draft §7,
 * src/identity/limits.ts): one over a limit refuses the token, with one
 * operator line per issuer. Only own properties are read. The raw token never
 * enters the principal, and no claim value is ever logged.
 *
 * @since v2.0 (Phase 17)
 */
import { hasLoneSurrogate } from '../canonical.js';
import { PERSISTED_LIMITS } from '../contracts.js';
import type { DelegationHop, Principal, VerifiedToken } from '../contracts.js';
import { escapeForDisplay } from '../display.js';
import { isClaimPersonSource } from './config.js';
import type { FrozenIssuer, IdentitySnapshot } from './config.js';
import { admitPrincipal, scopesWithinLimits } from './limits.js';

// ─── Public API ───

/**
 * Map a verified token to a frozen Principal for `endpoint`, or return null
 * to refuse it (the caller answers 401).
 *
 * Refuses: an issuer the snapshot does not trust (exact match); an audience
 * that is not exactly one value equal to the endpoint's configured resource
 * (RT-19), or a `resource` that disagrees with it; a `sub` that is not a
 * non-empty string of at most 256 UTF-8 bytes; an `act` chain deeper than 8
 * hops or with a malformed hop; a missing or empty tenant claim; a missing
 * person claim, or a PersonResolver that fails or gives no answer; a hop
 * issuer, tenant label, person value, client ID or allowlisted claim value
 * over 256 UTF-8 bytes (QA W3-L2); and a lone (unpaired) UTF-16 surrogate in
 * the subject, a hop subject or issuer, the client ID, a scope, the tenant
 * label, the person value or an allowlisted claim value. The issuer needs no
 * check of its own: a trusted issuer URL is printable ASCII and matched
 * exactly. A valid pair, such as an emoji, is accepted.
 *
 * It also refuses a principal over MCPack's identity limits (draft §7): more
 * than 128 scopes, a scope over 256 bytes or more than 4,096 bytes of scopes
 * as JSON (checked before the PersonResolver is asked), and an issuer over
 * 2,048 bytes or a `quotaKey` or `userKey` that JSON escaping grows past
 * 2,048 (checked on the built principal). Each prints one operator line, at
 * most once per process per issuer.
 *
 * `quotaKey` is built from issuer, tenant, subject and client ID, and
 * `userKey` from issuer and person value, so a refreshed token keeps both
 * (TM-04). A PersonResolver is called only for a token that passed every
 * other check. The principal returned is admitted (src/identity/limits.ts):
 * it passes the check again without a copy.
 *
 * @since v2.0 (Phase 17)
 */
export async function mapVerifiedToken(
  token: VerifiedToken,
  endpoint: 'mcp' | 'approver',
  identity: IdentitySnapshot,
): Promise<Principal | null> {
  if (endpoint !== 'mcp' && endpoint !== 'approver') return null;
  if (!isObject(token)) return null;
  // Every token member is read as an own property: an inherited (polluted
  // Object.prototype) value never stands in for a missing one (QA W3-L1).
  const extra = own(token, 'extra');
  if (!isObject(extra)) return null;

  // The issuer: exact lookup among the trusted issuers.
  const issuer = own(extra, 'iss');
  if (typeof issuer !== 'string') return null;
  const config = identity.issuers.get(issuer);
  if (config === undefined) return null;

  // Second audience check (RT-19): exactly one audience, this endpoint's.
  const expected = own(identity.resources, endpoint);
  if (typeof expected !== 'string') return null;
  if (!isSingleAudience(own(extra, 'aud'), expected)) return null;
  const resource = own(token, 'resource');
  if (resource !== undefined && !isSameResource(resource, expected)) return null;

  const subject = own(extra, 'sub');
  if (!isBoundedName(subject)) return null;

  const delegation = parseDelegation(own(extra, 'act'));
  if (delegation === null) return null;

  const clientId = own(token, 'clientId');
  if (typeof clientId !== 'string' || !isIdentityValue(clientId)) return null;
  const scopes = ownStrings(own(token, 'scopes'));
  if (scopes === undefined || scopes.some(hasLoneSurrogate)) return null;
  if (!scopesWithinLimits(scopes)) {
    warnOverLimit(config.issuer);
    return null;
  }
  const expiresAt = own(token, 'expiresAt');
  if (expiresAt !== undefined && !(typeof expiresAt === 'number' && Number.isFinite(expiresAt))) return null;

  const rawClaims = own(extra, 'claims');
  const claims = isObject(rawClaims) ? rawClaims : undefined;

  const tenant = canonicalTenant(config, claims);
  if (tenant === undefined) return null;

  const picked = allowlistedClaims(config, claims);
  if (picked === undefined) return null;

  const person = await personValue(config, token, claims);
  if (person === undefined) return null;

  const principal: Principal = {
    kind: 'verified',
    issuer,
    subject,
    ...(clientId !== '' ? { clientId } : {}),
    tenant,
    delegation: Object.freeze(delegation),
    scopes: Object.freeze(scopes),
    quotaKey: JSON.stringify([issuer, tenant, subject, clientId]),
    userKey: JSON.stringify([issuer, person]),
    ...(expiresAt !== undefined ? { tokenExpiresAt: expiresAt } : {}),
    claims: picked,
  };
  // Draft §7: MCPack's own principals pass the same check as any other; over a limit, the token is refused.
  return admitPrincipal(Object.freeze(principal), () => warnOverLimit(config.issuer)) ?? null;
}

// ─── Internal ───

/** A non-null object that is not an array. */
function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An own property, or undefined: an inherited value is never read as a claim. */
function own(source: object, key: string): unknown {
  return Object.hasOwn(source, key) ? (source as Record<string, unknown>)[key] : undefined;
}

/**
 * A copy of an array whose every slot is an own string, or undefined. A hole
 * is never read through the prototype, so it refuses the list.
 */
function ownStrings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = own(value, `${i}`);
    if (typeof item !== 'string') return undefined;
    list.push(item);
  }
  return list;
}

/**
 * The byte limit on every identity string in a principal: the subject limit
 * from the contracts, reused for the values QA W3-L2 found unbounded, so no
 * new contract field is needed before ADR-004's revision.
 */
const VALUE_BYTES = PERSISTED_LIMITS.subjectBytes;

/** At most VALUE_BYTES UTF-8 bytes. */
function isWithinLimit(value: string): boolean {
  return Buffer.byteLength(value, 'utf8') <= VALUE_BYTES;
}

/** At most VALUE_BYTES UTF-8 bytes, with no lone (unpaired) UTF-16 surrogate. */
function isIdentityValue(value: string): boolean {
  return isWithinLimit(value) && !hasLoneSurrogate(value);
}

/** A non-empty string of at most VALUE_BYTES UTF-8 bytes, with no lone surrogate. */
function isBoundedName(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && isIdentityValue(value);
}

/** One audience string, or a one-element array of one, equal to `expected`. */
function isSingleAudience(aud: unknown, expected: string): boolean {
  const value: unknown = Array.isArray(aud) && aud.length === 1 ? own(aud, '0') : aud;
  return value === expected;
}

/** The verifier's `resource`, when present, must be the same URL as the endpoint's audience. */
function isSameResource(resource: unknown, expected: string): boolean {
  return resource instanceof URL && resource.href === new URL(expected).href;
}

/**
 * The RFC 8693 `act` chain, nearest actor first. More than
 * PERSISTED_LIMITS.delegationHops hops, or any malformed hop, refuses the
 * token (null): the chain is never truncated. A hop without `iss` keeps
 * `issuer` absent.
 */
function parseDelegation(act: unknown): DelegationHop[] | null {
  const hops: DelegationHop[] = [];
  let current = act;
  while (current !== undefined) {
    if (!isObject(current)) return null;
    if (hops.length === PERSISTED_LIMITS.delegationHops) return null;
    const subject = own(current, 'sub');
    const issuer = own(current, 'iss');
    if (!isBoundedName(subject)) return null;
    if (issuer !== undefined && !isBoundedName(issuer)) return null;
    hops.push(Object.freeze(issuer === undefined ? { subject } : { subject, issuer }));
    current = own(current, 'act');
  }
  return hops;
}

/** The canonical tenant (D-17-16): the namespace, or `<namespace>/<claim value>`; undefined refuses. */
function canonicalTenant(config: FrozenIssuer, claims: object | undefined): string | undefined {
  if (config.tenant === 'single') return config.namespace;
  const label = claims === undefined ? undefined : own(claims, config.tenant.claim);
  if (!isBoundedName(label)) return undefined;
  return `${config.namespace}/${label}`;
}

/**
 * The person value (RT-03): the configured person claim, or the
 * PersonResolver's answer. Either must be a non-empty string of at most
 * VALUE_BYTES bytes with no lone surrogate. A resolver that throws, gives no
 * non-empty string, gives one over the limit or gives one with a lone surrogate
 * refuses the token, with one warning that names no claim value and not the
 * answer (D-17-39 item 4, QA W3-L2).
 */
async function personValue(
  config: FrozenIssuer,
  token: VerifiedToken,
  claims: object | undefined,
): Promise<string | undefined> {
  const source = config.person;
  if (isClaimPersonSource(source)) {
    const value = claims === undefined ? undefined : own(claims, source.claim);
    return isBoundedName(value) ? value : undefined;
  }
  let answer: unknown;
  try {
    answer = await source.resolver(token, config.issuer);
  } catch {
    warnResolver(config, source.version, 'threw');
    return undefined;
  }
  if (typeof answer !== 'string' || answer === '') {
    warnResolver(config, source.version, 'gave no person key');
    return undefined;
  }
  if (!isWithinLimit(answer)) {
    warnResolver(config, source.version, `gave a person key over ${VALUE_BYTES} bytes`);
    return undefined;
  }
  if (hasLoneSurrogate(answer)) {
    warnResolver(config, source.version, 'gave a person key with a lone (unpaired) UTF-16 surrogate');
    return undefined;
  }
  return answer;
}

/**
 * The issuers whose identity-limits line was printed in this process. Only a
 * trusted issuer from configuration enters, never caller text, so the set is
 * bounded by the issuers configured.
 */
const OVER_LIMIT_ISSUERS = new Set<string>();

/**
 * The operator line (draft §7; its wording names a long issuer too since 20-RV-5), at most once per process per
 * issuer; the issuer display-escaped. Its two causes: the scope limits, checked first, and a long issuer, the only
 * other limit the mapping's own principal can pass (`quotaKey`, from an issuer of 1,235 bytes; docs/contracts.md §2.3).
 */
function warnOverLimit(issuer: string): void {
  if (OVER_LIMIT_ISSUERS.has(issuer)) return;
  OVER_LIMIT_ISSUERS.add(issuer);
  console.warn(
    `MCPack: a token from issuer "${escapeForDisplay(issuer)}" was refused: its principal is over MCPack's identity limits ` +
      '(PERSISTED_LIMITS; most often its scopes: more than 128 scopes, a scope over 256 bytes, or more than 4,096 bytes of scopes as JSON; ' +
      "or a long issuer URL, with which the token's tenant, subject and client ID take quotaKey over 2,048 bytes). " +
      "Check what this issuer puts in access tokens for this server's audiences (the MCP endpoint and the approver endpoint).",
  );
}

/** One line, with configuration names only: never the token, a claim value or the resolver's error. */
function warnResolver(config: FrozenIssuer, version: string, what: string): void {
  console.warn(
    `MCPack: the PersonResolver (version ${JSON.stringify(version)}) of a trusted issuer in namespace ` +
      `${JSON.stringify(config.namespace)} ${what}, so the token was refused.`,
  );
}

/**
 * Allowlisted claims with string, number or boolean values, in a frozen object
 * with no prototype. An allowlisted string over VALUE_BYTES, or with a lone
 * surrogate, refuses the token (undefined): it is never dropped, cut short or
 * repaired (QA W3-L2).
 */
function allowlistedClaims(
  config: FrozenIssuer,
  claims: object | undefined,
): Readonly<Record<string, string | number | boolean>> | undefined {
  const picked: Record<string, string | number | boolean> = Object.create(null);
  for (const name of config.claims) {
    const value = claims === undefined ? undefined : own(claims, name);
    if (typeof value === 'string' && !isIdentityValue(value)) return undefined;
    if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      picked[name] = value;
    }
  }
  return Object.freeze(picked);
}
