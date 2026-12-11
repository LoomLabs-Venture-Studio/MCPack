/**
 * The configured role mapping (D-17-27): verified principal → role name,
 * replacing v1's single static `defaultRole` for verified callers.
 *
 * Rules are configuration, snapshotted and validated at startup. The first
 * rule whose conditions all hold gives the role; a principal no rule places
 * gets no role, and so no tools (default deny). A rule's role must be one of
 * the configured roles, never an Object.prototype member name (RR-2) and never
 * a name with a lone (unpaired) UTF-16 surrogate, which canonical JSON
 * (RFC 8785) refuses in the evidence records the role goes into; a claim
 * condition may name only an allowlisted claim.
 *
 * @since v2.0 (Phase 17)
 */
import { fieldPath, hasLoneSurrogate } from '../canonical.js';
import type { RoleMapping } from '../contracts.js';
import { describeValue, isPrototypeMemberName } from '../roles.js';
import type { RoleConfig } from '../types.js';

// ─── Public API ───

/**
 * One role-mapping rule. Every condition given in `when` must hold; `when: {}`
 * matches every verified principal.
 * - `issuer`, `tenant` (canonical), `subject`: exact match.
 * - `scopesAll`: every listed scope is granted; `scopesAny`: at least one is.
 * - `claims`: each named allowlisted claim equals the value (type included).
 *
 * @since v2.0 (Phase 17)
 */
export interface RoleMappingRule {
  readonly when: {
    readonly issuer?: string;
    readonly tenant?: string;
    readonly subject?: string;
    readonly scopesAll?: readonly string[];
    readonly scopesAny?: readonly string[];
    readonly claims?: Readonly<Record<string, string | number | boolean>>;
  };
  readonly role: string;
}

/**
 * Build the RoleMapping from configured rules, or wrap a RoleMapping function.
 *
 * - Undefined: a mapping that places nobody (default deny).
 * - Rules: copied, validated and frozen now; changing them later has no
 *   effect. They place verified principals only.
 * - A function: called as given; an answer that is not a configured role, a
 *   role name with a lone UTF-16 surrogate, or a throw gives no role (it never
 *   throws), with one warning per kind of failure.
 *
 * Startup refuses: a rule whose role is unknown, an Object.prototype member
 * name or a name with a lone UTF-16 surrogate; a claim condition on a claim
 * outside `allowlistedClaims`; unknown keys;
 * empty conditions that would read as restrictions (`scopesAll: []`,
 * `scopesAny: []`, `claims: {}`); and rules or a function when `roles` is
 * undefined (allowAll), where a mapping would have no effect.
 *
 * @since v2.0 (Phase 17)
 */
export function createRoleMapping(
  input: readonly RoleMappingRule[] | RoleMapping | undefined,
  opts: { roles: RoleConfig | undefined; allowlistedClaims: ReadonlySet<string> },
): RoleMapping {
  const roles = own(opts, 'roles');
  const allowlisted = own(opts, 'allowlistedClaims');
  if (roles !== undefined && !isObject(roles)) {
    throw new Error(`MCPack: the role mapping's roles must be a role configuration, but it is ${describeValue(roles)}.`);
  }
  if (!(allowlisted instanceof Set)) {
    throw new Error(`MCPack: the role mapping's allowlistedClaims must be a Set of claim names, but it is ${describeValue(allowlisted)}.`);
  }

  if (input === undefined) return Object.freeze(placeNobody);
  if (roles === undefined) {
    throw new Error(
      'MCPack: config.roleMapping is set, but there are no roles (allowAll: true), so every caller already sees ' +
        'every tool and the mapping would have no effect. Remove roleMapping, or define roles.',
    );
  }
  if (typeof input === 'function') return wrapFunction(input, roles);
  if (!Array.isArray(input)) {
    throw new Error(`MCPack: config.roleMapping must be an array of rules or a function, but it is ${describeValue(input)}.`);
  }

  const slots: unknown[] = Array.from({ length: input.length }, (_, i) => own(input, `${i}`));
  const rules: readonly FrozenRule[] = Object.freeze(
    slots.map((raw, i) => snapshotRule(raw, `config.roleMapping[${i}]`, roles, allowlisted as ReadonlySet<unknown>)),
  );
  const mapping: RoleMapping = (principal) => {
    if (!isObject(principal) || own(principal, 'kind') !== 'verified') return undefined;
    for (const rule of rules) {
      if (matches(rule, principal)) return rule.role;
    }
    return undefined;
  };
  return Object.freeze(mapping);
}

// ─── Internal ───

const RULE_KEYS: readonly string[] = ['when', 'role'];
const WHEN_KEYS: readonly string[] = ['issuer', 'tenant', 'subject', 'scopesAll', 'scopesAny', 'claims'];

interface FrozenRule {
  readonly role: string;
  readonly issuer?: string;
  readonly tenant?: string;
  readonly subject?: string;
  readonly scopesAll?: readonly string[];
  readonly scopesAny?: readonly string[];
  readonly claims?: ReadonlyArray<readonly [string, string | number | boolean]>;
}

const placeNobody: RoleMapping = () => undefined;

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(source: object, key: string): unknown {
  return Object.hasOwn(source, key) ? (source as Record<string, unknown>)[key] : undefined;
}

/** A configured role: an own role name that is not an Object.prototype member. */
function isConfiguredRole(roles: object, name: string): boolean {
  return !isPrototypeMemberName(name) && Object.hasOwn(roles, name);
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
 * The refusal of a condition with a lone (unpaired) UTF-16 surrogate, which
 * canonical JSON refuses in the configuration fingerprint (and which no
 * verified principal holds): it names the field, never the value (D-20-16).
 */
function loneSurrogateError(where: string): Error {
  return new Error(`MCPack: ${where} has a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses.`);
}

function optionalString(value: unknown, where: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && value !== '') {
    if (hasLoneSurrogate(value)) throw loneSurrogateError(where);
    return value;
  }
  throw new Error(`MCPack: ${where} must be a non-empty string, but it is ${describeValue(value)}.`);
}

/** A non-empty list of non-empty scope names, or undefined. */
function optionalScopes(value: unknown, where: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value) && value.length > 0) {
    const list: unknown[] = Array.from({ length: value.length }, (_, i) => own(value, `${i}`));
    if (list.every((scope) => typeof scope === 'string' && scope !== '')) {
      const lone = list.findIndex((scope) => hasLoneSurrogate(scope as string));
      if (lone !== -1) throw loneSurrogateError(`${where}[${lone}]`);
      return Object.freeze(list as string[]);
    }
  }
  throw new Error(
    `MCPack: ${where} must be a non-empty array of scope names (leave it out to match any scopes), ` +
      `but it is ${describeValue(value)}.`,
  );
}

function snapshotClaimConditions(
  value: unknown,
  where: string,
  allowlisted: ReadonlySet<unknown>,
): ReadonlyArray<readonly [string, string | number | boolean]> | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value) || Object.keys(value).length === 0) {
    throw new Error(
      `MCPack: ${where} must be an object of claim names and values (leave it out to match any claims), ` +
        `but it is ${describeValue(value)}.`,
    );
  }
  const conditions: Array<readonly [string, string | number | boolean]> = [];
  for (const name of Object.keys(value)) {
    if (isPrototypeMemberName(name)) {
      throw new Error(
        `MCPack: ${where} names the claim ${JSON.stringify(name)}, the name of an Object.prototype member, ` +
          'which MCPack refuses as a claim name.',
      );
    }
    if (!allowlisted.has(name)) {
      throw new Error(
        `MCPack: ${where} names the claim ${JSON.stringify(name)}, which is not in any trusted issuer's claims ` +
          'allowlist, so it would never match. Add it to the issuer\'s claims, or remove the condition.',
      );
    }
    const expected = own(value, name);
    const ok =
      typeof expected === 'string' ||
      typeof expected === 'boolean' ||
      (typeof expected === 'number' && Number.isFinite(expected));
    if (!ok) {
      throw new Error(
        `MCPack: ${where} compares the claim ${JSON.stringify(name)} with ${describeValue(expected)}; ` +
          'a claim condition is a string, a finite number or a boolean.',
      );
    }
    if (typeof expected === 'string' && hasLoneSurrogate(expected)) throw loneSurrogateError(fieldPath(where, [name]));
    conditions.push(Object.freeze([name, expected as string | number | boolean] as const));
  }
  return Object.freeze(conditions);
}

function snapshotRule(raw: unknown, where: string, roles: object, allowlisted: ReadonlySet<unknown>): FrozenRule {
  if (!isObject(raw)) {
    throw new Error(`MCPack: ${where} must be a rule { when, role }, but it is ${describeValue(raw)}.`);
  }
  refuseUnknownKeys(raw, RULE_KEYS, where);

  const role = own(raw, 'role');
  if (typeof role !== 'string' || role === '') {
    throw new Error(`MCPack: ${where}.role must be a role name, but it is ${describeValue(role)}.`);
  }
  if (isPrototypeMemberName(role)) {
    throw new Error(
      `MCPack: ${where}.role is ${JSON.stringify(role)}, the name of an Object.prototype member, ` +
        'which MCPack refuses as a role-mapping target. Rename the role.',
    );
  }
  if (hasLoneSurrogate(role)) {
    // Named by its place, not its value.
    throw new Error(
      `MCPack: ${where}.role has a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses. ` +
        'Rename the role.',
    );
  }
  if (!isConfiguredRole(roles, role)) {
    throw new Error(
      `MCPack: ${where}.role is ${JSON.stringify(role)}, which is not defined in config.roles. ` +
        'Define the role, or map to one that exists.',
    );
  }

  const when = own(raw, 'when');
  if (when === undefined) {
    throw new Error(`MCPack: ${where} has no when. Use when: {} to match every verified caller.`);
  }
  if (!isObject(when)) {
    throw new Error(`MCPack: ${where}.when must be an object of conditions, but it is ${describeValue(when)}.`);
  }
  refuseUnknownKeys(when, WHEN_KEYS, `${where}.when`);

  const rule: FrozenRule = {
    role,
    issuer: optionalString(own(when, 'issuer'), `${where}.when.issuer`),
    tenant: optionalString(own(when, 'tenant'), `${where}.when.tenant`),
    subject: optionalString(own(when, 'subject'), `${where}.when.subject`),
    scopesAll: optionalScopes(own(when, 'scopesAll'), `${where}.when.scopesAll`),
    scopesAny: optionalScopes(own(when, 'scopesAny'), `${where}.when.scopesAny`),
    claims: snapshotClaimConditions(own(when, 'claims'), `${where}.when.claims`, allowlisted),
  };
  return Object.freeze(rule);
}

/** Whether every condition of `rule` holds for `principal` (own properties only). */
function matches(rule: FrozenRule, principal: object): boolean {
  if (rule.issuer !== undefined && own(principal, 'issuer') !== rule.issuer) return false;
  if (rule.tenant !== undefined && own(principal, 'tenant') !== rule.tenant) return false;
  if (rule.subject !== undefined && own(principal, 'subject') !== rule.subject) return false;
  if (rule.scopesAll !== undefined || rule.scopesAny !== undefined) {
    const granted = grantedScopes(principal);
    if (rule.scopesAll !== undefined && !rule.scopesAll.every((scope) => granted.has(scope))) return false;
    if (rule.scopesAny !== undefined && !rule.scopesAny.some((scope) => granted.has(scope))) return false;
  }
  if (rule.claims !== undefined) {
    const claims = own(principal, 'claims');
    if (!isObject(claims)) return false;
    for (const [name, expected] of rule.claims) {
      if (own(claims, name) !== expected) return false;
    }
  }
  return true;
}

function grantedScopes(principal: object): ReadonlySet<string> {
  const scopes = own(principal, 'scopes');
  if (!Array.isArray(scopes)) return new Set();
  const granted = new Set<string>();
  for (let i = 0; i < scopes.length; i += 1) {
    const scope = own(scopes, `${i}`);
    if (typeof scope === 'string') granted.add(scope);
  }
  return granted;
}

/**
 * A RoleMapping function used as given: only a configured role name with no
 * lone surrogate is passed on. A role from the function may be built from
 * claims at runtime; one with a lone surrogate gives no role (default deny).
 */
function wrapFunction(fn: RoleMapping, roles: object): RoleMapping {
  const warned = { threw: false, answer: false, surrogate: false };
  const mapping: RoleMapping = (principal) => {
    let answer: unknown;
    try {
      answer = fn(principal);
    } catch {
      if (!warned.threw) {
        warned.threw = true;
        console.warn('MCPack: the roleMapping function threw, so the caller gets no role (no tools). Shown once.');
      }
      return undefined;
    }
    if (typeof answer === 'string' && hasLoneSurrogate(answer)) {
      if (!warned.surrogate) {
        warned.surrogate = true;
        console.warn(
          'MCPack: the roleMapping function returned a role name with a lone (unpaired) UTF-16 surrogate, ' +
            'so the caller gets no role (no tools). Shown once.',
        );
      }
      return undefined;
    }
    if (typeof answer === 'string' && isConfiguredRole(roles, answer)) return answer;
    if (answer !== undefined && !warned.answer) {
      warned.answer = true;
      console.warn(
        'MCPack: the roleMapping function returned something that is not a configured role, ' +
          'so the caller gets no role (no tools). Shown once.',
      );
    }
    return undefined;
  };
  return Object.freeze(mapping);
}
