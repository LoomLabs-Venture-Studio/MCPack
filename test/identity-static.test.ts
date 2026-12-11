/**
 * The static resolver (D-17-18, D-17-20): tests SR-1 to SR-6, plus the
 * carried items for plan 17-12: a defaultRole named like an Object.prototype
 * member is a startup refusal (RR-2), and the static configuration's tenant
 * form, byte limits and role are validated (SR-5).
 */
import { describe, it, expect } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import {
  assertStaticAllowed,
  createStaticPrincipal,
  staticConfigFromDefaultRole,
  validateStaticConfig,
} from '../src/identity/static.js';
import { resolveGateMode } from '../src/identity/config.js';
import type { StaticPrincipalConfig } from '../src/identity/config.js';
import { admitPrincipal, isAdmittedPrincipal } from '../src/identity/limits.js';
import { PROTOTYPE_MEMBER_NAMES, snapshotRoleConfig } from '../src/roles.js';
import { assemble } from '../src/serve.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { MCPackConfig, RoleConfig } from '../src/types.js';

const ROLES = snapshotRoleConfig(
  { reader: { tools: ['list'] }, admin: { tools: '*' } },
  ['list', 'delete'],
  { mode: 'enforce' },
) as RoleConfig;

const STATIC: StaticPrincipalConfig = {
  issuer: 'static',
  subject: 'operator',
  tenant: 'local',
  userKey: JSON.stringify(['static', 'operator']),
  role: 'reader',
  clientId: 'cli',
};

/** A configuration as plain JS would pass it, wrong types included. */
function untyped(value: unknown): StaticPrincipalConfig {
  return value as StaticPrincipalConfig;
}

/** Assert that `run` throws an `MCPack:` refusal containing every fragment; returns the message. */
function refusal(run: () => unknown, ...fragments: string[]): string {
  let message: string | undefined;
  try {
    run();
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message, 'expected a refusal').toBeDefined();
  expect(message!.startsWith('MCPack: ')).toBe(true);
  for (const fragment of fragments) expect(message).toContain(fragment);
  return message!;
}

const AT_256 = 'é'.repeat(128);
const OVER_256 = `${AT_256}a`;

// ─── SR-1 ───

describe('SR-1: the static principal comes wholly from configuration', () => {
  it('SR-1: createStaticPrincipal returns a frozen static principal with every configured field', () => {
    const principal = createStaticPrincipal(STATIC);
    expect(principal).toEqual({
      kind: 'static',
      issuer: 'static',
      subject: 'operator',
      clientId: 'cli',
      tenant: 'local',
      delegation: [],
      scopes: [],
      budgetKey: JSON.stringify(['static', 'local', 'operator', 'cli']),
      userKey: JSON.stringify(['static', 'operator']),
      claims: {},
    });
    expect(Object.keys(principal).sort()).toEqual(
      ['budgetKey', 'claims', 'clientId', 'delegation', 'issuer', 'kind', 'scopes', 'subject', 'tenant', 'userKey'],
    );
    expect(Object.isFrozen(principal)).toBe(true);
    expect(Object.isFrozen(principal.delegation)).toBe(true);
    expect(Object.isFrozen(principal.scopes)).toBe(true);
    expect(Object.isFrozen(principal.claims)).toBe(true);
  });

  it('SR-1: without a clientId, clientId is absent and the budget key uses ""', () => {
    const { clientId: _dropped, ...noClient } = STATIC;
    const principal = createStaticPrincipal(noClient);
    expect(Object.hasOwn(principal, 'clientId')).toBe(false);
    expect(principal.budgetKey).toBe(JSON.stringify(['static', 'local', 'operator', '']));
  });

  it('SR-1: changing the configuration after creation changes nothing', () => {
    const config = { ...STATIC };
    const principal = createStaticPrincipal(config);
    config.subject = 'someone-else';
    config.tenant = 'other';
    expect(principal.subject).toBe('operator');
    expect(principal.tenant).toBe('local');
  });

  it('SR-1: createStaticPrincipal refuses a malformed configuration', () => {
    refusal(() => createStaticPrincipal(untyped({ ...STATIC, subject: '' })), 'subject');
  });
});

// ─── SR-7: the identity limits (draft §7, 20-07a) ───

/**
 * A static configuration whose derived budgetKey, `JSON.stringify([issuer, tenant, subject, clientId])`, is exactly
 * `bytes` long: 256 control characters in the subject (JSON writes each as six bytes), the rest in the clientId.
 * Every field is within its own limit.
 */
function staticWithBudgetKey(bytes: number): StaticPrincipalConfig {
  const subject = '\u0001'.repeat(256);
  const base = Buffer.byteLength(JSON.stringify(['static', 'local', subject, '']), 'utf8');
  const need = bytes - base;
  const clientId = '\u0001'.repeat(Math.floor(need / 6)) + 'a'.repeat(need % 6);
  const config = { ...STATIC, subject, clientId };
  expect(Buffer.byteLength(JSON.stringify([config.issuer, config.tenant, subject, clientId]), 'utf8')).toBe(bytes);
  expect(Buffer.byteLength(clientId, 'utf8')).toBeLessThanOrEqual(256);
  return config;
}

/** The message `assemble` throws for `config`, or undefined when it starts. */
function startupError(config: MCPackConfig): string | undefined {
  const tools = [{ name: 'list', inputSchema: { type: 'object' as const, properties: {} }, handler: () => 'ok' }];
  const input = { ...createBuildBackend(tools), serverInfo: { name: 'sr-7', version: '1.0.0' }, store: createTestMemoryStateStore() };
  try {
    assemble(config, input).handle.destroy();
  } catch (error: unknown) {
    return (error as Error).message;
  }
  return undefined;
}

const BUDGET_KEY_REFUSAL =
  "MCPack: the static principal's budgetKey (the JSON of its issuer, tenant, subject and clientId) is 2049 bytes long; " +
  'it may be at most 2048 bytes (UTF-8, PERSISTED_LIMITS.principalKeyBytes). JSON writes a control character as six ' +
  'bytes: shorten these fields, or take the control characters out.';

describe('SR-7: the static principal is held to the identity limits (draft §7)', () => {
  it('SR-7: a derived budgetKey of 2,048 bytes passes, and of 2,049 is refused, naming the field', () => {
    expect(PERSISTED_LIMITS.principalKeyBytes).toBe(2048);
    validateStaticConfig(staticWithBudgetKey(2048), ROLES);
    expect(createStaticPrincipal(staticWithBudgetKey(2048)).budgetKey).toHaveLength(2048);
    expect(refusal(() => validateStaticConfig(staticWithBudgetKey(2049), ROLES))).toBe(BUDGET_KEY_REFUSAL);
    expect(refusal(() => createStaticPrincipal(staticWithBudgetKey(2049)))).toBe(BUDGET_KEY_REFUSAL);
  });

  it('SR-7: identity.static with a 2,049-byte budgetKey stops startup', () => {
    const roles = { reader: { tools: ['list'] } };
    expect(startupError({ roles, identity: { static: staticWithBudgetKey(2049) } })).toBe(BUDGET_KEY_REFUSAL);
    expect(startupError({ roles, identity: { static: staticWithBudgetKey(2048) } })).toBeUndefined();
  });

  it('SR-7: config.developerApprover.principal with a 2,049-byte budgetKey stops startup', () => {
    const roles = { reader: { tools: ['list'] } };
    const developerApprover = { principal: staticWithBudgetKey(2049), tokenFile: 'developer-token' };
    expect(startupError({ roles, identity: { static: STATIC }, developerApprover })).toBe(
      `MCPack: config.developerApprover.principal: ${BUDGET_KEY_REFUSAL.replace(/^MCPack: /, '')}`,
    );
    const atLimit = { principal: staticWithBudgetKey(2048), tokenFile: 'developer-token' };
    expect(startupError({ roles, identity: { static: STATIC }, developerApprover: atLimit })).toBeUndefined();
  });

  it('SR-7: the static principal is admitted when it is made: it passes the check again as it is', () => {
    const principal = createStaticPrincipal(STATIC);
    expect(isAdmittedPrincipal(principal)).toBe(true);
    expect(admitPrincipal(principal)).toBe(principal);
    const largest = createStaticPrincipal(staticWithBudgetKey(2048));
    expect(admitPrincipal(largest)).toBe(largest);
  });
});

// ─── SR-2 to SR-4: where the static principal may run ───

describe('SR-2 to SR-4: assertStaticAllowed', () => {
  it('SR-2: over HTTP without explicit enablement the static principal is refused (TM-03)', () => {
    refusal(
      () => assertStaticAllowed({ transport: 'http', endpoint: 'mcp', mode: 'enforce', allowStaticOverHttp: false }),
      'not allowed over HTTP without explicit enablement',
      'allowStaticOverHttp',
    );
  });

  it('SR-3: over HTTP with allowStaticOverHttp: true, enforce mode still refuses it', () => {
    refusal(
      () => assertStaticAllowed({ transport: 'http', endpoint: 'mcp', mode: 'enforce', allowStaticOverHttp: true }),
      'enforce mode never runs the static principal over HTTP',
    );
  });

  it('SR-3: an inherited allowStaticOverHttp is not read (the SR-2 refusal applies)', () => {
    const input = Object.assign(Object.create({ allowStaticOverHttp: true }), {
      transport: 'http',
      endpoint: 'mcp',
      mode: 'enforce',
    }) as Parameters<typeof assertStaticAllowed>[0];
    refusal(() => assertStaticAllowed(input), 'not allowed over HTTP without explicit enablement');
  });

  it.each([
    ['stdio', false],
    ['stdio', true],
    ['http', false],
    ['http', true],
  ] as const)('SR-4: the approver endpoint refuses the static principal (%s, allowStaticOverHttp %s)', (transport, allow) => {
    refusal(
      () => assertStaticAllowed({ transport, endpoint: 'approver', mode: 'enforce', allowStaticOverHttp: allow }),
      'approver endpoint',
    );
  });

  it('SR-4: stdio at the mcp endpoint is allowed', () => {
    expect(() =>
      assertStaticAllowed({ transport: 'stdio', endpoint: 'mcp', mode: 'enforce', allowStaticOverHttp: false }),
    ).not.toThrow();
  });

  it.each([
    ['an unknown transport', { transport: 'ws', endpoint: 'mcp', mode: 'enforce', allowStaticOverHttp: false }, 'transport'],
    ['an unknown endpoint', { transport: 'stdio', endpoint: 'admin', mode: 'enforce', allowStaticOverHttp: false }, 'endpoint'],
    ['watch mode', { transport: 'stdio', endpoint: 'mcp', mode: 'watch', allowStaticOverHttp: false }, 'watch-only mode'],
  ])('SR-4: %s is refused', (_label, input, fragment) => {
    refusal(() => assertStaticAllowed(input as Parameters<typeof assertStaticAllowed>[0]), fragment);
  });
});

// ─── SR-5: configuration validation ───

describe('SR-5: validateStaticConfig and the defaultRole shorthand', () => {
  it('SR-5: a valid configuration with a defined role passes', () => {
    expect(() => validateStaticConfig(STATIC, ROLES)).not.toThrow();
  });

  it('SR-5: a role that is not an own role is refused', () => {
    refusal(() => validateStaticConfig({ ...STATIC, role: 'ghost' }, ROLES), '"ghost"', 'not defined');
  });

  it('SR-5: any role name is accepted when there are no roles (allowAll), except prototype member names', () => {
    expect(() => validateStaticConfig({ ...STATIC, role: 'anything' }, undefined)).not.toThrow();
    refusal(() => validateStaticConfig({ ...STATIC, role: 'constructor' }, undefined), 'Object.prototype');
  });

  it.each(PROTOTYPE_MEMBER_NAMES)('SR-5: the role %s (an Object.prototype member) is refused (RR-2)', (role) => {
    refusal(() => validateStaticConfig({ ...STATIC, role }, ROLES), JSON.stringify(role), 'Object.prototype');
  });

  it.each([
    ['issuer', ''],
    ['subject', ''],
    ['tenant', ''],
    ['userKey', ''],
    ['role', ''],
    ['subject', 7],
    ['clientId', ''],
    ['clientId', 7],
  ])('SR-5: %s set to %j is refused', (field, value) => {
    refusal(() => validateStaticConfig(untyped({ ...STATIC, [field]: value }), ROLES), field);
  });

  it.each(['issuer', 'subject', 'tenant', 'userKey', 'role'])('SR-5: a missing %s is refused', (field) => {
    const config: Record<string, unknown> = { ...STATIC };
    delete config[field];
    refusal(() => validateStaticConfig(untyped(config), ROLES), field);
  });

  it('SR-5: an inherited field is not read', () => {
    const { subject: _dropped, ...rest } = STATIC;
    const config = Object.assign(Object.create({ subject: 'operator' }), rest) as StaticPrincipalConfig;
    refusal(() => validateStaticConfig(config, ROLES), 'subject');
  });

  it.each([
    ['not an object', 'static'],
    ['null', null],
    ['an unknown key', { ...STATIC, scopes: ['admin'] }],
  ])('SR-5: a configuration that is %s is refused', (_label, config) => {
    refusal(() => validateStaticConfig(untyped(config), ROLES), 'static principal');
  });

  it.each(['local', 'corp', 'corp/tenant-1', 'corp/a/b', `corp/${AT_256}`, `${'n'.repeat(32)}/x`])(
    'SR-5: the canonical tenant %s is accepted',
    (tenant) => {
      expect(() => validateStaticConfig({ ...STATIC, tenant }, ROLES)).not.toThrow();
    },
  );

  it.each([
    ['a space in the namespace', 'my corp'],
    ['an empty label', 'corp/'],
    ['an empty namespace', '/tenant-1'],
    ['a 33-character namespace', 'n'.repeat(33)],
    ['a label over 256 bytes', `corp/${OVER_256}`],
    ['a dot in the namespace', 'corp.eu/t'],
  ])('SR-5: a tenant with %s is refused', (_label, tenant) => {
    refusal(() => validateStaticConfig({ ...STATIC, tenant }, ROLES), 'tenant');
  });

  it.each([
    ['issuer', AT_256, OVER_256],
    ['subject', AT_256, OVER_256],
    ['clientId', AT_256, OVER_256],
    ['userKey', 'k'.repeat(1024), 'k'.repeat(1025)],
  ])('SR-5: %s is capped (at the limit accepted, one byte over refused)', (field, at, over) => {
    expect(() => validateStaticConfig({ ...STATIC, [field]: at }, ROLES)).not.toThrow();
    refusal(() => validateStaticConfig({ ...STATIC, [field]: over }, ROLES), field, 'bytes');
  });

  it('SR-5: a role name over 64 bytes is refused even without roles', () => {
    refusal(() => validateStaticConfig({ ...STATIC, role: 'r'.repeat(65) }, undefined), 'role', '64 bytes');
  });

  it("SR-5: staticConfigFromDefaultRole('reader') gives the documented stdio shorthand", () => {
    const config = staticConfigFromDefaultRole('reader');
    expect(config).toEqual({
      issuer: 'static',
      subject: 'stdio',
      tenant: 'local',
      userKey: JSON.stringify(['static', 'stdio']),
      role: 'reader',
    });
    expect(Object.isFrozen(config)).toBe(true);
    expect(() => validateStaticConfig(config!, ROLES)).not.toThrow();
  });

  it('SR-5: staticConfigFromDefaultRole(undefined) is undefined', () => {
    expect(staticConfigFromDefaultRole(undefined)).toBeUndefined();
  });

  it.each(PROTOTYPE_MEMBER_NAMES)('SR-5: a defaultRole of %s is a startup refusal, not a warning (RR-2)', (role) => {
    refusal(() => staticConfigFromDefaultRole(role), 'config.defaultRole', JSON.stringify(role), 'Object.prototype');
  });

  it.each([
    ['empty', ''],
    ['a number', 5],
    ['null', null],
    ['over 64 bytes', 'r'.repeat(65)],
  ])('SR-5: a defaultRole that is %s is refused', (_label, role) => {
    refusal(() => staticConfigFromDefaultRole(role as string), 'config.defaultRole');
  });
});

// ─── SR-6 ───

describe('SR-6: gate mode', () => {
  it("SR-6: resolveGateMode('watch') is refused at startup", () => {
    refusal(() => resolveGateMode('watch'), 'watch-only mode is not available yet');
  });

  it("SR-6: resolveGateMode(undefined) is 'enforce'", () => {
    expect(resolveGateMode(undefined)).toBe('enforce');
  });
});
