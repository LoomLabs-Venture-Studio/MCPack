/**
 * The static resolver (D-17-18): a principal given wholly by configuration,
 * for stdio and tests. It is refused over HTTP unless explicitly enabled, and
 * refused over HTTP in enforce mode even then (TM-03). It is refused at the
 * approver endpoint; the developer-approver option belongs to Phase 18.
 *
 * Configuration is read as own properties only and validated before use:
 * every refusal throws `MCPack: …` at startup and quotes names with
 * JSON.stringify. A field with a lone (unpaired) UTF-16 surrogate is refused
 * by name, without its value: the principal's strings and role go into
 * evidence records, and canonical JSON (RFC 8785) refuses one.
 *
 * @since v2.0 (Phase 17)
 */
import { hasLoneSurrogate } from '../canonical.js';
import { PERSISTED_LIMITS } from '../contracts.js';
import type { Principal } from '../contracts.js';
import { describeValue, isPrototypeMemberName } from '../roles.js';
import type { RoleConfig } from '../types.js';
import { resolveGateMode } from './config.js';
import type { StaticPrincipalConfig } from './config.js';
import { admitPrincipal } from './limits.js';

// ─── Public API ───

/**
 * Build the frozen static principal (`kind: 'static'`) from a validated copy
 * of `cfg`: no delegation, no scopes, no claims, `budgetKey` from issuer,
 * tenant, subject and client ID, and `userKey` as configured. It is admitted
 * as MCPack's own (src/identity/limits.ts), so it passes the identity check
 * again without a copy.
 *
 * @since v2.0 (Phase 17)
 */
export function createStaticPrincipal(cfg: StaticPrincipalConfig): Principal {
  const config = readStaticConfig(cfg);
  const principal: Principal = {
    kind: 'static',
    issuer: config.issuer,
    subject: config.subject,
    ...(config.clientId !== undefined ? { clientId: config.clientId } : {}),
    tenant: config.tenant,
    delegation: Object.freeze([]),
    scopes: Object.freeze([]),
    budgetKey: budgetKeyOf(config),
    userKey: config.userKey,
    claims: Object.freeze(Object.create(null) as Record<string, string | number | boolean>),
  };
  const admitted = admitPrincipal(Object.freeze(principal));
  /* v8 ignore next -- readStaticConfig holds every field within its draft §7 limit, the derived budgetKey included */
  if (admitted === undefined) throw new Error("MCPack: the static principal is over MCPack's identity limits.");
  return admitted;
}

/**
 * The v1 stdio shorthand: `defaultRole` becomes a static principal with
 * issuer `'static'`, subject `'stdio'`, tenant `'local'` and person key
 * `["static","stdio"]`. Undefined gives undefined. A role name that is empty,
 * not a string, over 64 bytes, an Object.prototype member (RR-2) or holds a
 * lone UTF-16 surrogate is refused at startup.
 *
 * @since v2.0 (Phase 17)
 */
export function staticConfigFromDefaultRole(role: string | undefined): StaticPrincipalConfig | undefined {
  if (role === undefined) return undefined;
  checkRoleName(role, 'config.defaultRole');
  return Object.freeze({
    issuer: 'static',
    subject: 'stdio',
    tenant: 'local',
    userKey: JSON.stringify(['static', 'stdio']),
    role,
  });
}

/**
 * Refuse a static principal where D-17-18 forbids it: at the approver
 * endpoint on any transport, over HTTP without `allowStaticOverHttp: true`,
 * and over HTTP in enforce mode even with it. Only an own
 * `allowStaticOverHttp` that is exactly `true` counts as enabled.
 *
 * @since v2.0 (Phase 17)
 */
export function assertStaticAllowed(input: {
  transport: 'stdio' | 'http';
  endpoint: 'mcp' | 'approver';
  mode: 'enforce';
  allowStaticOverHttp: boolean;
}): void {
  const transport = own(input, 'transport');
  const endpoint = own(input, 'endpoint');
  const mode = resolveGateMode(own(input, 'mode'));
  if (transport !== 'stdio' && transport !== 'http') {
    throw new Error(`MCPack: the static principal's transport must be 'stdio' or 'http', but it is ${describeValue(transport)}.`);
  }
  if (endpoint !== 'mcp' && endpoint !== 'approver') {
    throw new Error(`MCPack: the static principal's endpoint must be 'mcp' or 'approver', but it is ${describeValue(endpoint)}.`);
  }
  if (endpoint === 'approver') {
    throw new Error(
      'MCPack: the static principal is refused at the approver endpoint. Approvers present a verified token; ' +
        'a developer-approver option arrives in a later release.',
    );
  }
  if (transport === 'http') {
    if (own(input, 'allowStaticOverHttp') !== true) {
      throw new Error(
        'MCPack: the static principal is not allowed over HTTP without explicit enablement ' +
          '(identity.allowStaticOverHttp: true). Over HTTP, callers present verified tokens (identity.verifier).',
      );
    }
    if (mode === 'enforce') {
      throw new Error(
        'MCPack: enforce mode never runs the static principal over HTTP, even with identity.allowStaticOverHttp: true. ' +
          'Configure identity.verifier so HTTP callers present verified tokens.',
      );
    }
  }
}

/**
 * Validate a static principal configuration (SR-5): every field a non-empty
 * string within its byte limit and with no lone UTF-16 surrogate, the tenant
 * in canonical form (`<namespace>` or `<namespace>/<label>`), the derived
 * budgetKey within `PERSISTED_LIMITS.principalKeyBytes` (draft §7), no unknown
 * keys, and a role that is not an Object.prototype member name and, unless
 * `roles` is undefined (allowAll), is one of the configured roles.
 *
 * @since v2.0 (Phase 17)
 */
export function validateStaticConfig(cfg: StaticPrincipalConfig, roles: RoleConfig | undefined): void {
  const config = readStaticConfig(cfg);
  if (roles === undefined) return;
  if (typeof roles !== 'object' || roles === null || !Object.hasOwn(roles, config.role)) {
    throw new Error(
      `MCPack: the static principal's role ${JSON.stringify(config.role)} is not defined in config.roles. ` +
        'Define the role, or name one that exists.',
    );
  }
}

// ─── Internal ───

const STATIC_KEYS: readonly string[] = ['issuer', 'subject', 'tenant', 'userKey', 'role', 'clientId'];

/** The identity value limit (the contracts' subject limit), as for verified principals. */
const VALUE_BYTES = PERSISTED_LIMITS.subjectBytes;

/**
 * A static person key may mirror a verified one, which is the JSON of an
 * issuer URL and a person value of up to VALUE_BYTES; 1024 bytes leaves room
 * for both.
 */
const USER_KEY_BYTES = 1024;

/** Same rule as the trusted issuers' namespaces in config.ts. */
const NAMESPACE_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/** The longest canonical tenant: a 32-byte namespace, "/" and a VALUE_BYTES label. */
const TENANT_BYTES = 32 + 1 + VALUE_BYTES;

function own(source: object, key: string): unknown {
  return Object.hasOwn(source, key) ? (source as Record<string, unknown>)[key] : undefined;
}

/** The refusal of a field with a lone surrogate: it names the field, never the value. */
function loneSurrogateError(field: string, advice = ''): Error {
  return new Error(`MCPack: ${field} has a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses.${advice}`);
}

function boundedString(value: unknown, field: string, maxBytes: number): string {
  if (typeof value !== 'string' || value === '') {
    throw new Error(`MCPack: the static principal's ${field} must be a non-empty string, but it is ${describeValue(value)}.`);
  }
  if (hasLoneSurrogate(value)) throw loneSurrogateError(`the static principal's ${field}`);
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes > maxBytes) {
    throw new Error(`MCPack: the static principal's ${field} is ${bytes} bytes long; it may be at most ${maxBytes} bytes (UTF-8).`);
  }
  return value;
}

/**
 * A role name: a non-empty string of at most 64 bytes that is not an
 * Object.prototype member (RR-2) and has no lone UTF-16 surrogate.
 */
function checkRoleName(role: unknown, field: string): string {
  if (typeof role !== 'string' || role === '') {
    throw new Error(`MCPack: ${field} must be a non-empty role name, but it is ${describeValue(role)}.`);
  }
  if (hasLoneSurrogate(role)) throw loneSurrogateError(field, ' Rename the role.');
  if (isPrototypeMemberName(role)) {
    throw new Error(
      `MCPack: ${field} is ${JSON.stringify(role)}, the name of an Object.prototype member, which MCPack refuses as a ` +
        'role name. Rename the role.',
    );
  }
  const bytes = Buffer.byteLength(role, 'utf8');
  if (bytes > PERSISTED_LIMITS.roleBytes) {
    throw new Error(
      `MCPack: ${field} ${JSON.stringify(role)} is ${bytes} bytes long; role names are at most ` +
        `${PERSISTED_LIMITS.roleBytes} bytes (UTF-8).`,
    );
  }
  return role;
}

/** The canonical tenant form (D-17-16): a namespace, optionally followed by `/` and a label of at most VALUE_BYTES. */
function checkTenant(value: unknown): string {
  const tenant = boundedString(value, 'tenant', TENANT_BYTES);
  const slash = tenant.indexOf('/');
  const namespace = slash === -1 ? tenant : tenant.slice(0, slash);
  const label = slash === -1 ? undefined : tenant.slice(slash + 1);
  const labelOk = label === undefined || (label !== '' && Buffer.byteLength(label, 'utf8') <= VALUE_BYTES);
  if (!NAMESPACE_PATTERN.test(namespace) || !labelOk) {
    throw new Error(
      `MCPack: the static principal's tenant ${JSON.stringify(tenant)} is not a canonical tenant: use a namespace ` +
        `matching /^[A-Za-z0-9_-]{1,32}$/, optionally followed by "/" and a label of 1 to ${VALUE_BYTES} bytes.`,
    );
  }
  return tenant;
}

/** The static principal's budgetKey: the JSON of issuer, tenant, subject and client ID ("" when absent). */
function budgetKeyOf(config: Readonly<StaticPrincipalConfig>): string {
  return JSON.stringify([config.issuer, config.tenant, config.subject, config.clientId ?? '']);
}

/**
 * The derived budgetKey within `principalKeyBytes` (draft §7). Each field is
 * within its own limit, but JSON writes a control character as six bytes, so
 * their JSON can still be longer.
 */
function checkBudgetKey(config: Readonly<StaticPrincipalConfig>): void {
  const bytes = Buffer.byteLength(budgetKeyOf(config), 'utf8');
  if (bytes > PERSISTED_LIMITS.principalKeyBytes) {
    throw new Error(
      `MCPack: the static principal's budgetKey (the JSON of its issuer, tenant, subject and clientId) is ${bytes} bytes long; ` +
        `it may be at most ${PERSISTED_LIMITS.principalKeyBytes} bytes (UTF-8, PERSISTED_LIMITS.principalKeyBytes). ` +
        'JSON writes a control character as six bytes: shorten these fields, or take the control characters out.',
    );
  }
}

/** Copy and validate a static principal configuration. */
function readStaticConfig(cfg: unknown): Readonly<StaticPrincipalConfig> {
  if (typeof cfg !== 'object' || cfg === null || Array.isArray(cfg)) {
    throw new Error(`MCPack: the static principal configuration must be an object, but it is ${describeValue(cfg)}.`);
  }
  for (const key of Object.keys(cfg)) {
    if (!STATIC_KEYS.includes(key)) {
      throw new Error(
        `MCPack: the static principal configuration has the unknown key ${JSON.stringify(key)}; ` +
          `it accepts ${STATIC_KEYS.map((name) => JSON.stringify(name)).join(', ')}.`,
      );
    }
  }
  const clientId = own(cfg, 'clientId');
  const config = Object.freeze({
    issuer: boundedString(own(cfg, 'issuer'), 'issuer', VALUE_BYTES),
    subject: boundedString(own(cfg, 'subject'), 'subject', VALUE_BYTES),
    tenant: checkTenant(own(cfg, 'tenant')),
    userKey: boundedString(own(cfg, 'userKey'), 'userKey', USER_KEY_BYTES),
    role: checkRoleName(own(cfg, 'role'), "the static principal's role"),
    ...(clientId !== undefined ? { clientId: boundedString(clientId, 'clientId', VALUE_BYTES) } : {}),
  });
  checkBudgetKey(config);
  return config;
}
