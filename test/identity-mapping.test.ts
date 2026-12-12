/**
 * Token-to-principal mapping (D-17-14, D-17-15, D-17-16): tests IM-1 to IM-8,
 * the prototype regressions FU-18 (P-18), the gate-mode setting (D-17-20),
 * and the configured role mapping IM-9 (D-17-27).
 *
 * Every token is minted per run by the test identity kit; no token is recorded.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  snapshotIdentityConfig,
  resolveGateMode,
} from '../src/identity/config.js';
import type {
  IdentityConfig,
  IdentitySnapshot,
  IssuerMetadata,
  TrustedIssuerConfig,
} from '../src/identity/config.js';
import { admitPrincipal, isAdmittedPrincipal } from '../src/identity/limits.js';
import { mapVerifiedToken } from '../src/identity/principal.js';
import { createRoleMapping } from '../src/identity/role-mapping.js';
import type { RoleMappingRule } from '../src/identity/role-mapping.js';
import { createStaticPrincipal } from '../src/identity/static.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { RoleConfig } from '../src/types.js';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import type { PersonResolver, Principal, RoleMapping, VerifiedToken } from '../src/contracts.js';
import {
  AUDIENCE_APPROVER,
  AUDIENCE_MCP,
  DEFAULT_ISSUER,
  TestIssuer,
  actChain,
  decodeJwt,
  toVerifiedToken,
} from './support/identity-kit.js';
import type { KitVerifiedToken } from './support/identity-kit.js';
import { deepContains, newCanary } from './support/canary.js';

const ENFORCE = { mode: 'enforce' } as const;
const ISSUER_B = 'https://issuer-b.test.invalid';
const ISSUER_C = 'https://issuer-c.test.invalid';

/** A trusted issuer that names tenants by `tid` and people by `oid`. */
function issuerConfig(overrides: Partial<TrustedIssuerConfig> = {}): TrustedIssuerConfig {
  return {
    issuer: DEFAULT_ISSUER,
    namespace: 'corp',
    tenant: { claim: 'tid' },
    person: { claim: 'oid' },
    ...overrides,
  };
}

/** An identity configuration with both endpoint audiences. */
function identityConfig(overrides: Partial<IdentityConfig> = {}): IdentityConfig {
  return {
    issuers: [issuerConfig()],
    resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER },
    ...overrides,
  };
}

/** A configuration as plain JS would pass it, wrong types included. */
function untyped(value: unknown): IdentityConfig {
  return value as IdentityConfig;
}

/**
 * Assert that `run` throws an `MCPack:` startup refusal containing every fragment.
 * Returns the message for further checks.
 */
function refusal(run: () => unknown, ...fragments: string[]): string {
  let message: string | undefined;
  try {
    run();
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message, 'expected a startup refusal').toBeDefined();
  expect(message!.startsWith('MCPack: ')).toBe(true);
  for (const fragment of fragments) expect(message).toContain(fragment);
  return message!;
}

/** Metadata that lists only pairwise subject identifiers, as Entra ID v2 publishes. */
const PAIRWISE_ONLY: IssuerMetadata = { subjectTypesSupported: ['pairwise'] };
const PUBLIC: IssuerMetadata = { subjectTypesSupported: ['public'] };

afterEach(() => {
  vi.restoreAllMocks();
});

// ─── IM-8: startup refusals ───

describe('IM-8: identity configuration startup refusals', () => {
  const q = JSON.stringify;

  it('IM-8: accepts a complete configuration', () => {
    const snapshot = snapshotIdentityConfig(identityConfig(), ENFORCE);
    expect([...snapshot.issuers.keys()]).toEqual([DEFAULT_ISSUER]);
    expect(snapshot.resources).toEqual({ mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER });
  });

  it('IM-8: a duplicate issuer is refused, naming the issuer', () => {
    const config = identityConfig({
      issuers: [issuerConfig(), issuerConfig({ namespace: 'other' })],
    });
    refusal(() => snapshotIdentityConfig(config, ENFORCE), 'duplicate', q(DEFAULT_ISSUER), 'identity.issuers[1]');
  });

  it.each([
    ['empty', ''],
    ['33 characters', 'n'.repeat(33)],
    ['a space', 'my corp'],
    ['a slash', 'corp/eu'],
    ['a dot', 'corp.eu'],
    ['a trailing newline', 'corp\n'],
    ['a non-ASCII letter', 'corpé'],
  ])('IM-8: a namespace with %s is refused, naming the issuer', (_label, namespace) => {
    const config = identityConfig({ issuers: [issuerConfig({ namespace })] });
    refusal(() => snapshotIdentityConfig(config, ENFORCE), q(DEFAULT_ISSUER), 'namespace', q(namespace));
  });

  it.each([
    ['missing', undefined],
    ['a number', 7],
    ['null', null],
  ])('IM-8: a namespace that is %s is refused', (_label, namespace) => {
    const entry: Record<string, unknown> = { ...issuerConfig(), namespace };
    if (namespace === undefined) delete entry.namespace;
    refusal(() => snapshotIdentityConfig(untyped({ issuers: [entry] }), ENFORCE), q(DEFAULT_ISSUER), 'namespace');
  });

  it('IM-8: namespaces at the edge of the pattern are accepted', () => {
    const config = identityConfig({
      issuers: [
        issuerConfig({ namespace: 'n'.repeat(32) }),
        issuerConfig({ issuer: ISSUER_B, namespace: 'A-z_09' }),
        issuerConfig({ issuer: ISSUER_C, namespace: '-' }),
      ],
    });
    expect(snapshotIdentityConfig(config, ENFORCE).issuers.size).toBe(3);
  });

  it('IM-8: an issuer with no person claim and no person resolver is refused', () => {
    const entry: Record<string, unknown> = { ...issuerConfig() };
    delete entry.person;
    refusal(() => snapshotIdentityConfig(untyped({ issuers: [entry] }), ENFORCE), q(DEFAULT_ISSUER), 'person');
  });

  it.each([
    ['no version', {}],
    ['an empty version', { version: '' }],
    ['a numeric version', { version: 2 }],
  ])('IM-8: a person resolver with %s is refused', (_label, extra) => {
    const person = { resolver: () => 'p', ...extra };
    const config = untyped({ issuers: [{ ...issuerConfig(), person }] });
    refusal(() => snapshotIdentityConfig(config, ENFORCE), q(DEFAULT_ISSUER), 'version');
  });

  it.each([
    ['an empty object', {}],
    ['an empty claim', { claim: '' }],
    ['a numeric claim', { claim: 1 }],
    ['both a claim and a resolver', { claim: 'oid', resolver: () => 'p', version: '1' }],
    ['a resolver that is not a function', { resolver: 'directory', version: '1' }],
    ['an unknown key', { claim: 'oid', fallback: 'sub' }],
    ['a string', 'oid'],
    ['an Object.prototype member as the claim', { claim: 'constructor' }],
  ])('IM-8: a person source that is %s is refused', (_label, person) => {
    const config = untyped({ issuers: [{ ...issuerConfig(), person }] });
    refusal(() => snapshotIdentityConfig(config, ENFORCE), q(DEFAULT_ISSUER), 'person');
  });

  it('IM-8: a person resolver with a version is accepted', () => {
    const resolver = () => 'person-1';
    const snapshot = snapshotIdentityConfig(
      identityConfig({ issuers: [issuerConfig({ person: { resolver, version: 'directory-v1' } })] }),
      ENFORCE,
    );
    expect(snapshot.issuers.get(DEFAULT_ISSUER)!.person).toEqual({ resolver, version: 'directory-v1' });
  });

  it('IM-8: sub as the person claim without publicSubjects is refused, even with public metadata', () => {
    const config = identityConfig({
      issuers: [issuerConfig({ person: { claim: 'sub' } })],
      issuerMetadata: { [DEFAULT_ISSUER]: PUBLIC },
    });
    refusal(() => snapshotIdentityConfig(config, ENFORCE), q(DEFAULT_ISSUER), '"sub"', 'publicSubjects');
  });

  it('IM-8: sub as the person claim with publicSubjects but no discovery metadata (unreachable) is refused', () => {
    const config = identityConfig({ issuers: [issuerConfig({ person: { claim: 'sub' }, publicSubjects: true })] });
    refusal(() => snapshotIdentityConfig(config, ENFORCE), q(DEFAULT_ISSUER), 'discovery metadata');
  });

  it('IM-8: sub as the person claim for a pairwise-only issuer is refused', () => {
    const config = identityConfig({
      issuers: [issuerConfig({ person: { claim: 'sub' }, publicSubjects: true })],
      issuerMetadata: new Map([[DEFAULT_ISSUER, PAIRWISE_ONLY]]),
    });
    refusal(() => snapshotIdentityConfig(config, ENFORCE), q(DEFAULT_ISSUER), '"pairwise"', '"public"');
  });

  it.each([
    ['no subjectTypesSupported', {}],
    ['an empty list', { subjectTypesSupported: [] }],
    ['a string instead of a list', { subjectTypesSupported: 'public' }],
    ['a list with a non-string entry', { subjectTypesSupported: ['public', 1] }],
    ['a metadata entry that is not an object', 'public'],
  ])('IM-8: sub as the person claim with metadata that has %s is refused', (_label, metadata) => {
    const config = untyped({
      ...identityConfig(),
      issuers: [issuerConfig({ person: { claim: 'sub' }, publicSubjects: true })],
      issuerMetadata: { [DEFAULT_ISSUER]: metadata },
    });
    refusal(() => snapshotIdentityConfig(config, ENFORCE), q(DEFAULT_ISSUER));
  });

  it('IM-8: sub as the person claim is accepted with publicSubjects and metadata listing public', () => {
    const issuers = [issuerConfig({ person: { claim: 'sub' }, publicSubjects: true })];
    const both: IssuerMetadata = { subjectTypesSupported: ['pairwise', 'public'] };
    for (const issuerMetadata of [
      { [DEFAULT_ISSUER]: PUBLIC },
      new Map([[DEFAULT_ISSUER, both]]),
    ]) {
      expect(snapshotIdentityConfig(identityConfig({ issuers, issuerMetadata }), ENFORCE).issuers.size).toBe(1);
    }
  });

  it('IM-8: sub as the person claim reads discovery metadata from the verifier', () => {
    const issuers = [issuerConfig({ person: { claim: 'sub' }, publicSubjects: true })];
    const verifier = {
      verifyAccessToken: async () => {
        throw new Error('not called');
      },
      metadata: new Map([[DEFAULT_ISSUER, PUBLIC]]),
    };
    expect(snapshotIdentityConfig(identityConfig({ issuers, verifier }), ENFORCE).verifier).toBe(verifier);

    const pairwiseVerifier = { ...verifier, metadata: new Map([[DEFAULT_ISSUER, PAIRWISE_ONLY]]) };
    refusal(
      () => snapshotIdentityConfig(identityConfig({ issuers, verifier: pairwiseVerifier }), ENFORCE),
      q(DEFAULT_ISSUER),
      '"public"',
    );
  });

  it('IM-8: when operator metadata and the verifier disagree, a pairwise-only answer wins (fail closed)', () => {
    const issuers = [issuerConfig({ person: { claim: 'sub' }, publicSubjects: true })];
    const verifier = {
      verifyAccessToken: async () => {
        throw new Error('not called');
      },
      metadata: new Map([[DEFAULT_ISSUER, PAIRWISE_ONLY]]),
    };
    const config = identityConfig({ issuers, verifier, issuerMetadata: { [DEFAULT_ISSUER]: PUBLIC } });
    refusal(() => snapshotIdentityConfig(config, ENFORCE), q(DEFAULT_ISSUER), '"pairwise"');
  });

  it.each([
    ['an empty claim', { claim: '' }],
    ['a numeric claim', { claim: 3 }],
    ['an empty object', {}],
    ['an unknown string', 'multi'],
    ['an unknown key', { claim: 'tid', fallback: 'single' }],
    ['an Object.prototype member as the claim', { claim: '__proto__' }],
    ['missing', undefined],
  ])('IM-8: a tenant mode that is %s is refused', (_label, tenant) => {
    const entry: Record<string, unknown> = { ...issuerConfig(), tenant };
    if (tenant === undefined) delete entry.tenant;
    refusal(() => snapshotIdentityConfig(untyped({ issuers: [entry] }), ENFORCE), q(DEFAULT_ISSUER), 'tenant');
  });

  it.each([
    ['plain http on a public host', 'http://gate.test.invalid/mcp'],
    ['a relative path', '/mcp'],
    ['not a URL', 'gate mcp'],
    ['another scheme', 'ftp://gate.test.invalid/mcp'],
    ['a fragment', 'https://gate.test.invalid/mcp#x'],
    ['a query', 'https://gate.test.invalid/mcp?tenant=1'],
    ['credentials', 'https://user:pw@gate.test.invalid/mcp'],
    ['an empty string', ''],
  ])('IM-8: resources.mcp with %s is refused', (_label, mcp) => {
    const config = identityConfig({ resources: { mcp } });
    refusal(() => snapshotIdentityConfig(config, ENFORCE), 'identity.resources.mcp');
  });

  it.each([
    ['plain http on a public host', 'http://gate.test.invalid/approver'],
    ['a number', 443],
    ['not a URL', 'approver'],
  ])('IM-8: resources.approver with %s is refused', (_label, approver) => {
    const config = untyped({ ...identityConfig(), resources: { mcp: AUDIENCE_MCP, approver } });
    refusal(() => snapshotIdentityConfig(config, ENFORCE), 'identity.resources.approver');
  });

  it.each([
    'http://127.0.0.1:8080/mcp',
    'http://localhost/mcp',
    'http://[::1]:9000/mcp',
    'https://gate.test.invalid',
  ])('IM-8: resource %s is accepted (https, or http on a loopback host)', (mcp) => {
    expect(snapshotIdentityConfig(identityConfig({ resources: { mcp } }), ENFORCE).resources.mcp).toBe(mcp);
  });

  it('IM-8: resources.mcp equal to resources.approver is refused', () => {
    const config = identityConfig({ resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_MCP } });
    refusal(() => snapshotIdentityConfig(config, ENFORCE), 'identity.resources.mcp', 'identity.resources.approver', q(AUDIENCE_MCP));
  });

  it('IM-8: resources that differ only in URL normalisation count as equal and are refused', () => {
    const config = identityConfig({ resources: { mcp: 'https://GATE.test.invalid', approver: 'https://gate.test.invalid/' } });
    refusal(() => snapshotIdentityConfig(config, ENFORCE), 'same resource');
  });

  it.each([
    ['plain http on a public host', 'http://issuer.test.invalid'],
    ['not a URL', 'issuer'],
    ['a query', 'https://issuer.test.invalid?x=1'],
    ['an empty string', ''],
    ['a number', 1],
  ])('IM-8: an issuer URL with %s is refused', (_label, issuer) => {
    const config = untyped({ issuers: [{ ...issuerConfig(), issuer }] });
    refusal(() => snapshotIdentityConfig(config, ENFORCE), 'identity.issuers[0].issuer');
  });

  it.each([
    ['not an array', 'groups'],
    ['an empty name', ['']],
    ['a non-string name', [1]],
    ['an Object.prototype member', ['toString']],
  ])('IM-8: a claims allowlist that has %s is refused', (_label, claims) => {
    const config = untyped({ issuers: [{ ...issuerConfig(), claims }] });
    refusal(() => snapshotIdentityConfig(config, ENFORCE), q(DEFAULT_ISSUER), 'claims');
  });

  it('IM-8 (§7): a claims allowlist of 64 names starts, and of 65 is refused, naming the issuer\'s field', () => {
    const names = (n: number) => Array.from({ length: n }, (_, i) => `claim_${i}`);
    expect(snapshotIdentityConfig(identityConfig({ issuers: [issuerConfig({ claims: names(64) })] }), ENFORCE).issuers.get(DEFAULT_ISSUER)!.claims).toHaveLength(64);
    const message = refusal(
      () => snapshotIdentityConfig(identityConfig({ issuers: [issuerConfig({ claims: names(65) })] }), ENFORCE),
      'identity.issuers[0].claims',
      q(DEFAULT_ISSUER),
      '65',
      '64',
    );
    expect(message).toBe(
      `MCPack: identity.issuers[0].claims of issuer ${q(DEFAULT_ISSUER)} names 65 claims; a principal holds at most 64 ` +
        '(PERSISTED_LIMITS.principalClaims), so every token carrying them would be refused.',
    );
    // Duplicates are one name: 65 entries naming 64 claims start.
    const withDuplicate = [...names(64), 'claim_0'];
    expect(snapshotIdentityConfig(identityConfig({ issuers: [issuerConfig({ claims: withDuplicate })] }), ENFORCE).issuers.get(DEFAULT_ISSUER)!.claims).toHaveLength(64);
  });

  it('IM-8 (§7): a claim name of 256 UTF-8 bytes starts, and of 257 is refused, naming its place and not its value', () => {
    const at = 'a'.repeat(254) + '\u00e9';
    const over = 'a'.repeat(255) + '\u00e9';
    expect(snapshotIdentityConfig(identityConfig({ issuers: [issuerConfig({ claims: ['dept', at] })] }), ENFORCE).issuers.get(DEFAULT_ISSUER)!.claims).toEqual(['dept', at]);
    const message = refusal(
      () => snapshotIdentityConfig(identityConfig({ issuers: [issuerConfig({ claims: ['dept', over] })] }), ENFORCE),
      'identity.issuers[0].claims[1]',
      q(DEFAULT_ISSUER),
    );
    expect(message).toBe(
      `MCPack: identity.issuers[0].claims[1] of issuer ${q(DEFAULT_ISSUER)} is 257 bytes long; claim names are at most 256 ` +
        'bytes (UTF-8, PERSISTED_LIMITS.claimNameBytes).',
    );
    expect(message).not.toContain(over);
  });

  it('IM-8 (§7): a claim name with a lone surrogate is refused, naming its place', () => {
    for (const name of ['dept\ud800', '\udfff']) {
      const message = refusal(
        () => snapshotIdentityConfig(identityConfig({ issuers: [issuerConfig({ claims: ['level', name] })] }), ENFORCE),
        'identity.issuers[0].claims[1]',
        'lone (unpaired) UTF-16 surrogate',
      );
      expect(message).not.toContain(name);
    }
  });

  it('IM-8 (§7): the person and tenant claim names are not held to the allowlist\'s limits (they never enter the principal)', () => {
    const long = 'p'.repeat(300);
    const snapshot = snapshotIdentityConfig(identityConfig({ issuers: [issuerConfig({ person: { claim: long }, tenant: { claim: long } })] }), ENFORCE);
    expect(snapshot.issuers.get(DEFAULT_ISSUER)!.person).toEqual({ claim: long });
  });

  it.each([
    ['a string', 'yes'],
    ['a number', 1],
  ])('IM-8: publicSubjects that is %s is refused', (_label, publicSubjects) => {
    const config = untyped({ issuers: [{ ...issuerConfig(), publicSubjects }] });
    refusal(() => snapshotIdentityConfig(config, ENFORCE), q(DEFAULT_ISSUER), 'publicSubjects');
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['a string', 'https://issuer.test.invalid'],
  ])('IM-8: an identity configuration that is %s is refused', (_label, input) => {
    refusal(() => snapshotIdentityConfig(untyped(input), ENFORCE), 'identity');
  });

  it.each([
    ['identity', { ...identityConfig(), issuer: DEFAULT_ISSUER }, 'identity'],
    ['an issuer', { issuers: [{ ...issuerConfig(), audience: AUDIENCE_MCP }] }, 'identity.issuers[0]'],
    ['resources', { resources: { mcp: AUDIENCE_MCP, admin: AUDIENCE_APPROVER } }, 'identity.resources'],
  ])('IM-8: an unknown key in %s is refused', (_label, input, field) => {
    refusal(() => snapshotIdentityConfig(untyped(input), ENFORCE), field, 'unknown key');
  });

  it.each([
    ['issuers that are not an array', { issuers: { a: issuerConfig() } }, 'identity.issuers'],
    ['an issuer entry that is not an object', { issuers: ['https://issuer.test.invalid'] }, 'identity.issuers[0]'],
    ['resources that are not an object', { resources: AUDIENCE_MCP }, 'identity.resources'],
    ['a verifier without verifyAccessToken', { verifier: {} }, 'identity.verifier'],
    ['a resolver that is not a function', { resolver: {} }, 'identity.resolver'],
    ['issuerMetadata that is an array', { issuerMetadata: [] }, 'identity.issuerMetadata'],
    ['verifier metadata that is a string', { verifier: { verifyAccessToken: async () => ({}), metadata: 'x' } }, 'identity.verifier.metadata'],
    ['allowStaticOverHttp that is a string', { allowStaticOverHttp: 'true' }, 'identity.allowStaticOverHttp'],
    ['authorizationServers that is a string', { authorizationServers: DEFAULT_ISSUER }, 'identity.authorizationServers'],
    ['an authorization server that is not a URL', { authorizationServers: ['as'] }, 'identity.authorizationServers[0]'],
  ])('IM-8: %s is refused', (_label, input, field) => {
    refusal(() => snapshotIdentityConfig(untyped(input), ENFORCE), field);
  });

  it.each([
    ['not an object', 'static'],
    ['no subject', { issuer: 'static', tenant: 'local', userKey: 'k', role: 'support' }],
    ['an empty tenant', { issuer: 'static', subject: 's', tenant: '', userKey: 'k', role: 'support' }],
    ['a numeric userKey', { issuer: 'static', subject: 's', tenant: 'local', userKey: 1, role: 'support' }],
    ['no role', { issuer: 'static', subject: 's', tenant: 'local', userKey: 'k' }],
    ['an empty clientId', { issuer: 'static', subject: 's', tenant: 'local', userKey: 'k', role: 'r', clientId: '' }],
    ['an unknown key', { issuer: 'static', subject: 's', tenant: 'local', userKey: 'k', role: 'r', scopes: [] }],
  ])('IM-8: a static principal with %s is refused', (_label, staticConfig) => {
    refusal(() => snapshotIdentityConfig(untyped({ static: staticConfig }), ENFORCE), 'identity.static');
  });

  it('IM-8: refusals quote issuer names with JSON.stringify and name the field', () => {
    const odd = 'https://issuer.test.invalid/"quoted"';
    const message = refusal(
      () => snapshotIdentityConfig(identityConfig({ issuers: [issuerConfig({ issuer: odd, namespace: 'a b' })] }), ENFORCE),
      q(odd),
    );
    expect(message).toContain('identity.issuers[0].namespace');
  });
});

// ─── Snapshot shape ───

describe('IM-8: identity snapshot', () => {
  it('IM-8: no identity configuration gives an empty, frozen snapshot', () => {
    const snapshot = snapshotIdentityConfig(undefined, ENFORCE);
    expect(snapshot.issuers.size).toBe(0);
    expect(snapshot.resources).toEqual({});
    expect(snapshot.allowStaticOverHttp).toBe(false);
    expect(snapshot.authorizationServers).toEqual([]);
    expect(snapshot.verifier).toBeUndefined();
    expect(snapshot.resolver).toBeUndefined();
    expect(snapshot.static).toBeUndefined();
    expect(Object.isFrozen(snapshot)).toBe(true);
  });

  it('IM-8: authorizationServers defaults to the trusted issuer URLs in config order', () => {
    const snapshot = snapshotIdentityConfig(
      identityConfig({
        issuers: [issuerConfig({ issuer: ISSUER_C }), issuerConfig(), issuerConfig({ issuer: ISSUER_B, namespace: 'b' })],
      }),
      ENFORCE,
    );
    expect(snapshot.authorizationServers).toEqual([ISSUER_C, DEFAULT_ISSUER, ISSUER_B]);
  });

  it('IM-8: an endpoint left out of resources stays absent', () => {
    const approverOnly = snapshotIdentityConfig({ resources: { approver: AUDIENCE_APPROVER } }, ENFORCE);
    expect(approverOnly.resources).toEqual({ approver: AUDIENCE_APPROVER });
    expect(Object.hasOwn(approverOnly.resources, 'mcp')).toBe(false);
  });

  it('IM-8: a static principal without clientId keeps clientId absent', () => {
    const snapshot = snapshotIdentityConfig(
      { static: { issuer: 'static', subject: 'stdio', tenant: 'local', userKey: 'k', role: 'support' } },
      ENFORCE,
    );
    expect(snapshot.static).toEqual({ issuer: 'static', subject: 'stdio', tenant: 'local', userKey: 'k', role: 'support' });
    expect(Object.hasOwn(snapshot.static!, 'clientId')).toBe(false);
  });

  it('IM-8: explicit authorizationServers are kept as given', () => {
    const snapshot = snapshotIdentityConfig(identityConfig({ authorizationServers: [ISSUER_B] }), ENFORCE);
    expect(snapshot.authorizationServers).toEqual([ISSUER_B]);
  });

  it('IM-8: the snapshot is deeply frozen', () => {
    const resolver = () => null;
    const snapshot = snapshotIdentityConfig(
      identityConfig({
        issuers: [
          issuerConfig({ claims: ['dept'] }),
          issuerConfig({ issuer: ISSUER_B, tenant: 'single', person: { resolver: () => 'p', version: '1' } }),
        ],
        resolver,
        static: { issuer: 'static', subject: 'stdio', tenant: 'local', userKey: 'k', role: 'support', clientId: 'cli' },
        allowStaticOverHttp: true,
      }),
      ENFORCE,
    );
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.resources)).toBe(true);
    expect(Object.isFrozen(snapshot.authorizationServers)).toBe(true);
    expect(Object.isFrozen(snapshot.static)).toBe(true);
    expect(snapshot.static).toEqual({
      issuer: 'static',
      subject: 'stdio',
      tenant: 'local',
      userKey: 'k',
      role: 'support',
      clientId: 'cli',
    });
    expect(snapshot.allowStaticOverHttp).toBe(true);
    expect(snapshot.resolver).toBe(resolver);
    for (const entry of snapshot.issuers.values()) {
      expect(Object.isFrozen(entry)).toBe(true);
      expect(Object.isFrozen(entry.person)).toBe(true);
      expect(Object.isFrozen(entry.claims)).toBe(true);
      if (entry.tenant !== 'single') expect(Object.isFrozen(entry.tenant)).toBe(true);
    }
    expect(Object.isFrozen(snapshot.issuers)).toBe(true);
    const issuers = snapshot.issuers as Map<string, unknown>;
    expect(() => issuers.set(ISSUER_C, {})).toThrow(/read-only/);
    expect(() => issuers.delete(DEFAULT_ISSUER)).toThrow(/read-only/);
    expect(() => issuers.clear()).toThrow(/read-only/);
    expect(snapshot.issuers.size).toBe(2);
  });

  it('IM-8: changing the configuration after the call changes nothing', () => {
    const claims = ['dept'];
    const entry = issuerConfig({ claims }) as { -readonly [K in keyof TrustedIssuerConfig]: TrustedIssuerConfig[K] };
    const tenant = { claim: 'tid' };
    entry.tenant = tenant;
    const resources = { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER };
    const issuers = [entry];
    const config = { issuers, resources } as IdentityConfig;
    const snapshot = snapshotIdentityConfig(config, ENFORCE);

    claims.push('secret');
    tenant.claim = 'other';
    entry.namespace = 'evil';
    entry.person = { claim: 'sub' };
    issuers.push(issuerConfig({ issuer: ISSUER_B }));
    resources.mcp = 'https://attacker.test.invalid/mcp';
    (config as { allowStaticOverHttp?: boolean }).allowStaticOverHttp = true;

    const frozen = snapshot.issuers.get(DEFAULT_ISSUER)!;
    expect(frozen).toEqual({
      issuer: DEFAULT_ISSUER,
      namespace: 'corp',
      tenant: { claim: 'tid' },
      person: { claim: 'oid' },
      publicSubjects: false,
      claims: ['dept'],
    });
    expect(snapshot.issuers.has(ISSUER_B)).toBe(false);
    expect(snapshot.resources.mcp).toBe(AUDIENCE_MCP);
    expect(snapshot.allowStaticOverHttp).toBe(false);
  });

  it('IM-8: inherited (prototype) configuration keys are ignored', () => {
    const inherited = Object.create({ allowStaticOverHttp: true, publicSubjects: true });
    Object.assign(inherited, issuerConfig({ person: { claim: 'sub' } }));
    const config = Object.create({ allowStaticOverHttp: true });
    config.issuers = [inherited];
    config.issuerMetadata = { [DEFAULT_ISSUER]: PUBLIC };
    // publicSubjects is only inherited, so sub as the person claim is refused.
    refusal(() => snapshotIdentityConfig(config, ENFORCE), 'publicSubjects');
    const plain = Object.create({ allowStaticOverHttp: true });
    expect(snapshotIdentityConfig(plain, ENFORCE).allowStaticOverHttp).toBe(false);
  });
});

// ─── Gate mode (D-17-20) ───

describe('mode: gate mode (D-17-20)', () => {
  it("mode: undefined defaults to 'enforce'", () => {
    expect(resolveGateMode(undefined)).toBe('enforce');
  });

  it("mode: 'enforce' is accepted", () => {
    expect(resolveGateMode('enforce')).toBe('enforce');
  });

  it("mode: 'watch' is refused as not available yet", () => {
    refusal(() => resolveGateMode('watch'), 'config.mode', '"watch"', 'watch-only mode is not available yet');
  });

  it.each([null, '', 'Enforce', 'ENFORCE', 'enforce ', 'audit', 1, true, {}, ['enforce']])(
    'mode: %j is refused',
    (mode) => {
      refusal(() => resolveGateMode(mode), 'config.mode');
    },
  );

  it("mode: snapshotIdentityConfig refuses mode 'watch'", () => {
    const watch = { mode: 'watch' } as unknown as typeof ENFORCE;
    refusal(() => snapshotIdentityConfig(identityConfig(), watch), 'watch-only mode is not available yet');
  });
});

// ─── Token → principal (IM-1 to IM-7, RT-19) ───

const issuerA = new TestIssuer();
const issuerB = new TestIssuer({ issuer: ISSUER_B });

/** A snapshot trusting `issuers`, with both endpoint audiences. */
function mappingIdentity(
  issuers: TrustedIssuerConfig[] = [issuerConfig()],
  overrides: Partial<IdentityConfig> = {},
): IdentitySnapshot {
  return snapshotIdentityConfig(identityConfig({ issuers, ...overrides }), ENFORCE);
}

const IDENTITY = mappingIdentity();

function map(
  token: VerifiedToken,
  endpoint: 'mcp' | 'approver' = 'mcp',
  identity: IdentitySnapshot = IDENTITY,
): Promise<Principal | null> {
  return mapVerifiedToken(token, endpoint, identity);
}

/** The token with some `extra` members replaced, as a misbehaving verifier might hand it over. */
function withExtra(token: KitVerifiedToken, extra: Record<string, unknown>): VerifiedToken {
  return { ...token, extra: { ...token.extra, ...extra } };
}

/** Claims every warning or refusal must leave out (D-17-39 item 4, T-17-05-06). */
function claimValues(token: KitVerifiedToken): string[] {
  const claims = token.extra.claims;
  return [token.token, ...['sub', 'oid', 'tid', 'client_id', 'jti'].map((name) => String(claims[name]))];
}

describe('IM-1: principal fields (D-17-14)', () => {
  it('IM-1: a verified token maps to a principal with exactly the D-17-14 fields', async () => {
    const identity = mappingIdentity([issuerConfig({ claims: ['dept'] })]);
    const token = toVerifiedToken(
      issuerA,
      { act: actChain(2, { issuerless: [1] }), dept: 'finance', scope: 'mcp read' },
      { nowSeconds: 1_800_000_000 },
    );
    const principal = await map(token, 'mcp', identity);
    expect(principal).toEqual({
      kind: 'verified',
      issuer: DEFAULT_ISSUER,
      subject: 'user-1',
      clientId: 'app-a',
      scopes: ['mcp', 'read'],
      tenant: 'corp/tenant-1',
      delegation: [{ subject: 'agent-1', issuer: DEFAULT_ISSUER }, { subject: 'agent-2' }],
      quotaKey: JSON.stringify([DEFAULT_ISSUER, 'corp/tenant-1', 'user-1', 'app-a']),
      userKey: JSON.stringify([DEFAULT_ISSUER, 'person-1']),
      tokenExpiresAt: 1_800_000_300,
      claims: { dept: 'finance' },
    });
    expect(Object.keys(principal!).sort()).toEqual(
      ['claims', 'clientId', 'delegation', 'issuer', 'kind', 'quotaKey', 'scopes', 'subject', 'tenant', 'tokenExpiresAt', 'userKey'],
    );
  });

  it('IM-1: an empty client ID leaves clientId absent and keys the quota on ""', async () => {
    const principal = await map(toVerifiedToken(issuerA, {}, { clientId: '' }));
    expect(Object.hasOwn(principal!, 'clientId')).toBe(false);
    expect(principal!.quotaKey).toBe(JSON.stringify([DEFAULT_ISSUER, 'corp/tenant-1', 'user-1', '']));
  });

  it('IM-1: a token without expiresAt leaves tokenExpiresAt absent', async () => {
    const principal = await map(toVerifiedToken(issuerA, {}, { omit: ['exp'] }));
    expect(principal).not.toBeNull();
    expect(Object.hasOwn(principal!, 'tokenExpiresAt')).toBe(false);
  });

  it('IM-1: scopes are a frozen copy', async () => {
    const token = toVerifiedToken(issuerA, { scope: 'mcp read' });
    const principal = await map(token);
    token.scopes.push('admin');
    expect(principal!.scopes).toEqual(['mcp', 'read']);
    expect(Object.isFrozen(principal!.scopes)).toBe(true);
  });

  it.each([
    ['clientId is not a string', { clientId: 7 }],
    ['scopes is not an array', { scopes: 'mcp' }],
    ['a scope is not a string', { scopes: ['mcp', 1] }],
    ['expiresAt is not a number', { expiresAt: '1800000000' }],
    ['expiresAt is not finite', { expiresAt: Number.POSITIVE_INFINITY }],
  ])('IM-1: a token whose %s is refused', async (_label, fields) => {
    const token = { ...toVerifiedToken(issuerA), ...fields } as unknown as VerifiedToken;
    expect(await map(token)).toBeNull();
  });

  it.each([
    ['missing', undefined],
    ['not an object', 'claims'],
    ['an array', []],
  ])('IM-1: a token whose extra is %s is refused', async (_label, extra) => {
    const token = { ...toVerifiedToken(issuerA), extra } as unknown as VerifiedToken;
    expect(await map(token)).toBeNull();
  });
});

describe('IM-2: subject (FU-18)', () => {
  it.each([
    ['a number', 42],
    ['a boolean', true],
    ['an object', { id: 'user-1' }],
    ['an array', ['user-1']],
    ['null', null],
    ['an empty string', ''],
  ])('IM-2: a sub that is %s refuses the token, never coerced (FU-18)', async (_label, sub) => {
    expect(await map(toVerifiedToken(issuerA, { sub }))).toBeNull();
  });

  it('IM-2: a missing sub refuses the token (FU-18)', async () => {
    expect(await map(toVerifiedToken(issuerA, {}, { omit: ['sub'] }))).toBeNull();
  });

  it('IM-2: a sub over 256 UTF-8 bytes refuses the token, never truncated (FU-18)', async () => {
    const at256 = 'é'.repeat(128); // 128 characters, 256 bytes
    expect(Buffer.byteLength(at256, 'utf8')).toBe(256);
    expect((await map(toVerifiedToken(issuerA, { sub: at256 })))!.subject).toBe(at256);
    expect(await map(toVerifiedToken(issuerA, { sub: `${at256}a` }))).toBeNull();
  });
});

describe('IM-3: delegation chain (FU-18, T-S2)', () => {
  it('IM-3: the act chain maps nearest actor first', async () => {
    const principal = await map(toVerifiedToken(issuerA, { act: actChain(3) }));
    expect(principal!.delegation).toEqual([
      { subject: 'agent-1', issuer: DEFAULT_ISSUER },
      { subject: 'agent-2', issuer: DEFAULT_ISSUER },
      { subject: 'agent-3', issuer: DEFAULT_ISSUER },
    ]);
  });

  it('IM-3: no act claim gives an empty delegation chain', async () => {
    expect((await map(toVerifiedToken(issuerA)))!.delegation).toEqual([]);
  });

  it('IM-3: a chain of 8 hops is accepted', async () => {
    const principal = await map(toVerifiedToken(issuerA, { act: actChain(8) }));
    expect(principal!.delegation.map((hop) => hop.subject)).toEqual(
      ['agent-1', 'agent-2', 'agent-3', 'agent-4', 'agent-5', 'agent-6', 'agent-7', 'agent-8'],
    );
  });

  it('IM-3: a chain of 9 hops refuses the token, never truncated (FU-18) (T-S2)', async () => {
    expect(await map(toVerifiedToken(issuerA, { act: actChain(9) }))).toBeNull();
  });

  it('IM-3: a hop subject over 256 bytes refuses the token (FU-18)', async () => {
    const at256 = await map(toVerifiedToken(issuerA, { act: actChain(2, { subjectBytes: 256 }) }));
    expect(at256!.delegation.map((hop) => Buffer.byteLength(hop.subject, 'utf8'))).toEqual([256, 256]);
    const deep = actChain(3)!;
    ((deep.act as Record<string, unknown>).act as Record<string, unknown>).sub = 'x'.repeat(257);
    expect(await map(toVerifiedToken(issuerA, { act: deep }))).toBeNull();
  });

  it('IM-3: a hop without iss keeps issuer absent', async () => {
    const principal = await map(toVerifiedToken(issuerA, { act: actChain(3, { issuerless: [0, 2] }) }));
    const [first, second, third] = principal!.delegation;
    expect(Object.hasOwn(first!, 'issuer')).toBe(false);
    expect(second!.issuer).toBe(DEFAULT_ISSUER);
    expect(Object.hasOwn(third!, 'issuer')).toBe(false);
  });

  it.each([
    ['an array', [{ sub: 'agent-1' }]],
    ['a string', 'agent-1'],
    ['a number', 1],
    ['null', null],
    ['a hop with a numeric sub', { sub: 7 }],
    ['a hop without sub', { iss: DEFAULT_ISSUER }],
    ['a hop with an empty sub', { sub: '' }],
    ['a hop with a numeric iss', { sub: 'agent-1', iss: 5 }],
    ['a hop with an empty iss', { sub: 'agent-1', iss: '' }],
    ['a malformed third hop', { sub: 'agent-1', act: { sub: 'agent-2', act: { sub: ['agent-3'] } } }],
    ['a nested act that is an array', { sub: 'agent-1', act: [{ sub: 'agent-2' }] }],
  ])('IM-3: an act claim that is %s refuses the token (FU-18)', async (_label, act) => {
    expect(await map(toVerifiedToken(issuerA, { act }))).toBeNull();
  });

  it('IM-3: an inherited act member is ignored (own properties only)', async () => {
    const hop = Object.create({ iss: DEFAULT_ISSUER, act: { sub: 'agent-2' } }) as Record<string, unknown>;
    hop.sub = 'agent-1';
    const principal = await map(withExtra(toVerifiedToken(issuerA), { act: hop }));
    expect(principal!.delegation).toEqual([{ subject: 'agent-1' }]);
  });
});

describe('IM-4: refreshed tokens (TM-04)', () => {
  it('IM-4: a refreshed token (new jti, iat, exp) keeps the quota key and the person key', async () => {
    const first = toVerifiedToken(issuerA, {}, { nowSeconds: 1_800_000_000, ttlSeconds: 300 });
    issuerA.rotate();
    const refreshed = toVerifiedToken(issuerA, {}, { nowSeconds: 1_800_003_600, ttlSeconds: 3600 });
    for (const claim of ['jti', 'iat', 'exp']) {
      expect(refreshed.extra.claims[claim]).not.toEqual(first.extra.claims[claim]);
    }
    const before = await map(first);
    const after = await map(refreshed);
    expect(after!.quotaKey).toBe(before!.quotaKey);
    expect(after!.userKey).toBe(before!.userKey);
    expect(after!.tokenExpiresAt).not.toBe(before!.tokenExpiresAt);
  });
});

describe('IM-5: person key (RT-03, AP-16 identity part)', () => {
  it('IM-5: the person key comes from the configured person claim, not from sub', async () => {
    const identity = mappingIdentity([issuerConfig({ person: { claim: 'employee_id' } })]);
    const principal = await map(toVerifiedToken(issuerA, { employee_id: 'E-7' }), 'mcp', identity);
    expect(principal!.userKey).toBe(JSON.stringify([DEFAULT_ISSUER, 'E-7']));
  });

  it('IM-5: two clients of one person at a pairwise issuer get the same person key and different quota keys', async () => {
    const pairwise = (clientId: string): KitVerifiedToken => {
      const { payload } = decodeJwt(issuerA.mintPairwise('person-42', clientId));
      return toVerifiedToken(issuerA, { sub: payload.sub, client_id: payload.client_id, oid: payload.oid });
    };
    const first = await map(pairwise('app-a'));
    const second = await map(pairwise('app-b'));
    expect(first!.subject).not.toBe(second!.subject);
    expect(first!.userKey).toBe(JSON.stringify([DEFAULT_ISSUER, 'person-42']));
    expect(second!.userKey).toBe(first!.userKey);
    expect(second!.quotaKey).not.toBe(first!.quotaKey);
  });

  it('IM-5: a missing person claim refuses the token at the mcp and the approver endpoint', async () => {
    expect(await map(toVerifiedToken(issuerA, {}, { omit: ['oid'] }), 'mcp')).toBeNull();
    const approver = (opts: { omit?: string[] }) => toVerifiedToken(issuerA, {}, { aud: AUDIENCE_APPROVER, ...opts });
    expect(await map(approver({}), 'approver')).not.toBeNull();
    expect(await map(approver({ omit: ['oid'] }), 'approver')).toBeNull();
  });

  it.each([
    ['empty', ''],
    ['a number', 42],
    ['an array', ['person-1']],
  ])('IM-5: a person claim that is %s refuses the token', async (_label, oid) => {
    expect(await map(toVerifiedToken(issuerA, { oid }))).toBeNull();
  });

  it("IM-5: a PersonResolver's answer is the person key", async () => {
    const resolver = vi.fn<PersonResolver>(async () => 'directory-person-9');
    const identity = mappingIdentity([issuerConfig({ person: { resolver, version: 'dir-v1' } })]);
    const token = toVerifiedToken(issuerA, {}, { omit: ['oid'] });
    const principal = await map(token, 'mcp', identity);
    expect(principal!.userKey).toBe(JSON.stringify([DEFAULT_ISSUER, 'directory-person-9']));
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(resolver).toHaveBeenCalledWith(token, DEFAULT_ISSUER);
  });

  it('IM-5: a synchronous PersonResolver works too', async () => {
    const identity = mappingIdentity([issuerConfig({ person: { resolver: () => 'p-sync', version: '1' } })]);
    expect((await map(toVerifiedToken(issuerA), 'mcp', identity))!.userKey).toBe(JSON.stringify([DEFAULT_ISSUER, 'p-sync']));
  });

  it.each([
    ['returns undefined', () => undefined],
    ['returns an empty string', () => ''],
    ['returns a number', () => 42 as unknown as string],
    ['resolves to undefined', async () => undefined],
  ])('IM-5: a PersonResolver that %s refuses the token with one warning and no claim values', async (_label, resolver) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const identity = mappingIdentity([issuerConfig({ person: { resolver, version: 'dir-v1' } })]);
    const token = toVerifiedToken(issuerA);
    expect(await map(token, 'mcp', identity)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(warn.mock.calls[0]).toHaveLength(1);
    expect(line.startsWith('MCPack: ')).toBe(true);
    expect(line).not.toContain('\n');
    for (const value of claimValues(token)) expect(line).not.toContain(value);
  });

  it.each([
    ['throws', () => {
      throw new Error('lookup failed for user-1 in tenant-1');
    }],
    ['rejects', async () => {
      throw new Error('lookup failed for user-1 in tenant-1');
    }],
  ])('IM-5: a PersonResolver that %s refuses the token with one warning, without the error text', async (_label, resolver) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const identity = mappingIdentity([issuerConfig({ person: { resolver, version: 'dir-v1' } })]);
    const token = toVerifiedToken(issuerA);
    expect(await map(token, 'mcp', identity)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(line).not.toContain('lookup failed');
    expect(line).not.toContain('\n');
    for (const value of claimValues(token)) expect(line).not.toContain(value);
  });

  it('IM-5: the PersonResolver never sees a token refused by an earlier check', async () => {
    const resolver = vi.fn<PersonResolver>(() => 'p');
    const identity = mappingIdentity([issuerConfig({ person: { resolver, version: '1' } })]);
    expect(await map(toVerifiedToken(issuerA, {}, { aud: AUDIENCE_APPROVER }), 'mcp', identity)).toBeNull();
    expect(await map(toVerifiedToken(issuerA, { act: actChain(9) }), 'mcp', identity)).toBeNull();
    expect(await map(toVerifiedToken(issuerA, {}, { omit: ['tid'] }), 'mcp', identity)).toBeNull();
    expect(resolver).not.toHaveBeenCalled();
  });
});

describe('IM-6: canonical tenant (FU-18, RT-24, AP-15 identity part)', () => {
  it("IM-6: a single-tenant issuer's tenant is its namespace, with or without a tenant claim", async () => {
    const identity = mappingIdentity([issuerConfig({ namespace: 'solo', tenant: 'single' })]);
    expect((await map(toVerifiedToken(issuerA), 'mcp', identity))!.tenant).toBe('solo');
    expect((await map(toVerifiedToken(issuerA, {}, { omit: ['tid'] }), 'mcp', identity))!.tenant).toBe('solo');
  });

  it("IM-6: a claim issuer's tenant is <namespace>/<claim value>", async () => {
    expect((await map(toVerifiedToken(issuerA)))!.tenant).toBe('corp/tenant-1');
  });

  it('IM-6: a missing tenant claim refuses the token (FU-18)', async () => {
    expect(await map(toVerifiedToken(issuerA, {}, { omit: ['tid'] }))).toBeNull();
  });

  it('IM-6: an empty tenant claim refuses the token (FU-18)', async () => {
    expect(await map(toVerifiedToken(issuerA, { tid: '' }))).toBeNull();
  });

  it.each([
    ['a number', 7],
    ['an array', ['tenant-1']],
    ['null', null],
  ])('IM-6: a tenant claim that is %s refuses the token (FU-18)', async (_label, tid) => {
    expect(await map(toVerifiedToken(issuerA, { tid }))).toBeNull();
  });

  it('IM-6: the same tenant label from two namespaces gives two tenants (RT-24)', async () => {
    const identity = mappingIdentity([issuerConfig({ namespace: 'a' }), issuerConfig({ issuer: ISSUER_B, namespace: 'b' })]);
    const fromA = await map(toVerifiedToken(issuerA), 'mcp', identity);
    const fromB = await map(toVerifiedToken(issuerB), 'mcp', identity);
    expect(fromA!.tenant).toBe('a/tenant-1');
    expect(fromB!.tenant).toBe('b/tenant-1');
  });

  it('IM-6: two issuers sharing a namespace give the same tenant (AP-15)', async () => {
    const identity = mappingIdentity([
      issuerConfig({ namespace: 'shared' }),
      issuerConfig({ issuer: ISSUER_B, namespace: 'shared' }),
    ]);
    const fromA = await map(toVerifiedToken(issuerA), 'mcp', identity);
    const fromB = await map(toVerifiedToken(issuerB), 'mcp', identity);
    expect(fromA!.tenant).toBe('shared/tenant-1');
    expect(fromB!.tenant).toBe(fromA!.tenant);
    expect(fromB!.quotaKey).not.toBe(fromA!.quotaKey);
    expect(fromB!.userKey).not.toBe(fromA!.userKey);
  });

  it('IM-6: a tenant claim inherited through the prototype is not read', async () => {
    const token = toVerifiedToken(issuerA, {}, { omit: ['tid'] });
    const claims = Object.assign(Object.create({ tid: 'tenant-1' }), token.extra.claims);
    expect(await map(withExtra(token, { claims }))).toBeNull();
  });

  it('IM-6: a token without a claims object maps only for a single-tenant issuer with a resolver', async () => {
    const singleWithResolver = mappingIdentity([
      issuerConfig({ tenant: 'single', person: { resolver: () => 'p-1', version: '1' }, claims: ['dept'] }),
    ]);
    const singleWithClaim = mappingIdentity([issuerConfig({ tenant: 'single' })]);
    const token = withExtra(toVerifiedToken(issuerA, { dept: 'finance' }), { claims: undefined });
    const principal = await map(token, 'mcp', singleWithResolver);
    expect(principal!.tenant).toBe('corp');
    expect(principal!.claims).toEqual({});
    expect(await map(token, 'mcp', singleWithClaim)).toBeNull();
    expect(await map(token)).toBeNull();
  });
});

describe('IM-7: allowlisted claims and no raw token', () => {
  it('IM-7: only allowlisted claims appear, with string, number and boolean values only', async () => {
    const identity = mappingIdentity([issuerConfig({ claims: ['dept', 'level', 'admin', 'groups', 'nested', 'absent'] })]);
    const token = toVerifiedToken(issuerA, {
      dept: 'finance',
      level: 3,
      admin: false,
      groups: ['a', 'b'],
      nested: { x: 1 },
      secret: 'not-allowlisted',
    });
    const principal = await map(token, 'mcp', identity);
    expect(principal!.claims).toEqual({ dept: 'finance', level: 3, admin: false });
    expect(Object.keys(principal!.claims!).sort()).toEqual(['admin', 'dept', 'level']);
  });

  it('IM-7: an issuer without an allowlist gives an empty claims object', async () => {
    const principal = await map(toVerifiedToken(issuerA, { dept: 'finance' }));
    expect(principal!.claims).toEqual({});
  });

  it('IM-7: an inherited claim is not copied', async () => {
    const identity = mappingIdentity([issuerConfig({ claims: ['dept'] })]);
    const token = toVerifiedToken(issuerA);
    const claims = Object.assign(Object.create({ dept: 'finance' }), token.extra.claims);
    expect((await map(withExtra(token, { claims }), 'mcp', identity))!.claims).toEqual({});
  });

  it('IM-7: neither the raw token nor a non-allowlisted canary claim reaches the principal', async () => {
    const canary = newCanary();
    const identity = mappingIdentity([issuerConfig({ claims: ['dept'] })]);
    const token = toVerifiedToken(issuerA, { dept: 'finance', note: canary, act: actChain(2) });
    const principal = await map(token, 'mcp', identity);
    expect(principal).not.toBeNull();
    expect(deepContains(principal, token.token)).toBeUndefined();
    expect(deepContains(principal, canary)).toBeUndefined();
  });

  it('IM-7: the principal, its scopes, delegation, each hop and its claims are frozen', async () => {
    const identity = mappingIdentity([issuerConfig({ claims: ['dept'] })]);
    const principal = await map(toVerifiedToken(issuerA, { dept: 'finance', act: actChain(2) }), 'mcp', identity);
    expect(Object.isFrozen(principal)).toBe(true);
    expect(Object.isFrozen(principal!.scopes)).toBe(true);
    expect(Object.isFrozen(principal!.delegation)).toBe(true);
    for (const hop of principal!.delegation) expect(Object.isFrozen(hop)).toBe(true);
    expect(Object.isFrozen(principal!.claims)).toBe(true);
  });
});

describe('RT-19: second audience check and issuer lookup', () => {
  const approverToken = () => toVerifiedToken(issuerA, {}, { aud: AUDIENCE_APPROVER });

  it('RT-19: an approver-audience token maps at the approver endpoint and nowhere else', async () => {
    expect(await map(approverToken(), 'approver')).not.toBeNull();
    expect(await map(approverToken(), 'mcp')).toBeNull();
  });

  it('RT-19: an mcp-audience token is refused at the approver endpoint', async () => {
    expect(await map(toVerifiedToken(issuerA), 'approver')).toBeNull();
  });

  it('RT-19: a one-element audience array is accepted', async () => {
    expect(await map(toVerifiedToken(issuerA, {}, { aud: [AUDIENCE_MCP] }))).not.toBeNull();
  });

  it('RT-19: a token listing both audiences is refused at both endpoints', async () => {
    const both = toVerifiedToken(issuerA, {}, { aud: [AUDIENCE_MCP, AUDIENCE_APPROVER] });
    expect(await map(both, 'mcp')).toBeNull();
    expect(await map(both, 'approver')).toBeNull();
  });

  it.each([
    ['missing', undefined],
    ['a number', 443],
    ['an empty array', []],
    ['the right audience twice', [AUDIENCE_MCP, AUDIENCE_MCP]],
    ['an object', { aud: AUDIENCE_MCP }],
    ['another resource', 'https://gate.test.invalid/other'],
    ['the resource with a trailing slash', `${AUDIENCE_MCP}/`],
    ['an array holding a non-string', [443]],
  ])('RT-19: an audience that is %s is refused', async (_label, aud) => {
    const opts = aud === undefined ? { omit: ['aud'] } : { aud };
    expect(await map(toVerifiedToken(issuerA, {}, opts))).toBeNull();
  });

  it('RT-19: a resource that disagrees with the audience is refused', async () => {
    const token = toVerifiedToken(issuerA);
    expect(await map({ ...token, resource: new URL(AUDIENCE_APPROVER) })).toBeNull();
    expect(await map({ ...token, resource: 'https://gate.test.invalid/mcp' } as unknown as VerifiedToken)).toBeNull();
    const { resource: _dropped, ...withoutResource } = token;
    expect(await map(withoutResource)).not.toBeNull();
  });

  it('RT-19: an endpoint without a configured audience refuses every token', async () => {
    const mcpOnly = mappingIdentity([issuerConfig()], { resources: { mcp: AUDIENCE_MCP } });
    expect(await map(approverToken(), 'approver', mcpOnly)).toBeNull();
  });

  it('RT-19: an endpoint name other than mcp or approver is refused', async () => {
    expect(await map(toVerifiedToken(issuerA), 'constructor' as 'mcp')).toBeNull();
  });

  it('RT-19: an untrusted issuer is refused, including one differing only by a trailing slash', async () => {
    expect(await map(toVerifiedToken(new TestIssuer({ issuer: ISSUER_C })))).toBeNull();
    expect(await map(toVerifiedToken(new TestIssuer({ issuer: `${DEFAULT_ISSUER}/` })))).toBeNull();
    expect(await map(withExtra(toVerifiedToken(issuerA), { iss: 5 }))).toBeNull();
  });
});

// ─── W3-L1: inherited Object.prototype members (QA wave 3) ───

/**
 * Run `body` with `Object.prototype[key] = value`, as prototype pollution
 * elsewhere in the process would set it, and always restore it. Assertions
 * run after the restore, so the test runner never works on a polluted prototype.
 */
async function polluted<T>(key: string, value: unknown, body: () => T | Promise<T>): Promise<T> {
  const proto = Object.prototype as Record<string, unknown>;
  const had = Object.hasOwn(proto, key);
  const previous = proto[key];
  proto[key] = value;
  try {
    return await body();
  } finally {
    if (had) proto[key] = previous;
    else delete proto[key];
  }
}

/** Returns the error a startup call throws, or undefined. */
function thrown(run: () => unknown): Error | undefined {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  return undefined;
}

/** A token with some own members removed, as a third-party verifier might hand it over. */
function without(token: KitVerifiedToken, ...keys: string[]): VerifiedToken {
  const copy: Record<string, unknown> = { ...token };
  for (const key of keys) delete copy[key];
  return copy as unknown as VerifiedToken;
}

describe('W3-L1: inherited Object.prototype members never configure or map anything', () => {
  it('W3-L1: Object.prototype.claim set after startup does not bypass the PersonResolver', async () => {
    const resolver = vi.fn<PersonResolver>(async () => 'from-resolver');
    const identity = mappingIdentity([issuerConfig({ person: { resolver, version: 'v1' } })]);
    const principal = await polluted('claim', 'sub', () => map(toVerifiedToken(issuerA), 'mcp', identity));
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(principal!.userKey).toBe(JSON.stringify([DEFAULT_ISSUER, 'from-resolver']));
  });

  it('W3-L1: with Object.prototype.claim set, a resolver that gives no answer still refuses the token', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const resolver = vi.fn<PersonResolver>(() => undefined);
    const identity = mappingIdentity([issuerConfig({ person: { resolver, version: 'v1' } })]);
    const principal = await polluted('claim', 'sub', () => map(toVerifiedToken(issuerA), 'mcp', identity));
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(principal).toBeNull();
  });

  it('W3-L1: Object.prototype.claim at startup does not make a resolver issuer a "sub" issuer', async () => {
    const config = identityConfig({ issuers: [issuerConfig({ person: { resolver: () => 'p', version: 'v1' } })] });
    const error = await polluted('claim', 'sub', () => thrown(() => snapshotIdentityConfig(config, ENFORCE)));
    expect(error).toBeUndefined();
  });

  it.each([
    ['extra', (token: KitVerifiedToken) => token.extra],
    ['scopes', () => ['admin']],
    ['clientId', () => 'app-x'],
  ])('W3-L1: an inherited token %s is not read, so the token is refused', async (key, value) => {
    const token = toVerifiedToken(issuerA);
    const principal = await polluted(key, value(token), () => map(without(token, key)));
    expect(principal).toBeNull();
  });

  it.each([null, undefined, 'token', 42])('W3-L1: a token that is %j is refused, not read', async (token) => {
    expect(await map(token as unknown as VerifiedToken)).toBeNull();
  });

  it('W3-L1: an inherited expiresAt is not read', async () => {
    const principal = await polluted('expiresAt', 4_102_444_800, () => map(without(toVerifiedToken(issuerA), 'expiresAt')));
    expect(principal).not.toBeNull();
    expect(Object.hasOwn(principal!, 'tokenExpiresAt')).toBe(false);
  });

  it('W3-L1: an inherited resource is not read', async () => {
    const principal = await polluted('resource', new URL(AUDIENCE_APPROVER), () =>
      map(without(toVerifiedToken(issuerA), 'resource')),
    );
    expect(principal).not.toBeNull();
  });

  it('W3-L1: a hole in a one-element audience array is not filled from the prototype', async () => {
    const token = withExtra(toVerifiedToken(issuerA), { aud: new Array<string>(1) });
    expect(await polluted('0', AUDIENCE_MCP, () => map(token))).toBeNull();
  });

  it('W3-L1: a hole in scopes is not filled from the prototype', async () => {
    const scopes = ['mcp'];
    scopes.length = 2;
    const token = { ...toVerifiedToken(issuerA), scopes };
    expect(await polluted('1', 'admin', () => map(token))).toBeNull();
  });

  it('W3-L1: an inherited mode is not read', async () => {
    const opts = {} as typeof ENFORCE;
    const error = await polluted('mode', 'watch', () => thrown(() => snapshotIdentityConfig(identityConfig(), opts)));
    expect(error).toBeUndefined();
  });

  it('W3-L1: an inherited verifyAccessToken does not make {} a verifier', async () => {
    const config = untyped({ ...identityConfig(), verifier: {} });
    const error = await polluted('verifyAccessToken', async () => ({}), () => thrown(() => snapshotIdentityConfig(config, ENFORCE)));
    expect(error?.message).toContain('identity.verifier');
  });

  it('W3-L1: inherited verifier metadata does not confirm public subjects', async () => {
    const verifier = { verifyAccessToken: async (): Promise<never> => { throw new Error('not called'); } };
    const config = identityConfig({ issuers: [issuerConfig({ person: { claim: 'sub' }, publicSubjects: true })], verifier });
    const error = await polluted('metadata', new Map([[DEFAULT_ISSUER, PUBLIC]]), () =>
      thrown(() => snapshotIdentityConfig(config, ENFORCE)),
    );
    expect(error?.message).toContain('no discovery metadata');
  });

  it('W3-L1: a class-based verifier with members on its own prototype still works', () => {
    class ClassVerifier {
      get metadata(): ReadonlyMap<string, IssuerMetadata> {
        return new Map([[DEFAULT_ISSUER, PUBLIC]]);
      }
      async verifyAccessToken(): Promise<never> {
        throw new Error('not called');
      }
    }
    const verifier = new ClassVerifier();
    const config = identityConfig({ issuers: [issuerConfig({ person: { claim: 'sub' }, publicSubjects: true })], verifier });
    expect(snapshotIdentityConfig(config, ENFORCE).verifier).toBe(verifier);
  });

  it.each([
    ['issuers', () => untyped({ issuers: new Array(1) }), '0', () => issuerConfig(), 'identity.issuers[0]'],
    ['a claims allowlist', () => untyped({ issuers: [{ ...issuerConfig(), claims: sparse(['dept'], 2) }] }), '1', () => 'secret', 'claims[1]'],
    ['authorizationServers', () => untyped({ authorizationServers: sparse([DEFAULT_ISSUER], 2) }), '1', () => ISSUER_B, 'identity.authorizationServers[1]'],
  ])('W3-L1: a hole in %s is not filled from the prototype', async (_label, config, key, value, field) => {
    const error = await polluted(key, value(), () => thrown(() => snapshotIdentityConfig(config(), ENFORCE)));
    expect(error?.message).toContain(field);
  });

  it('W3-L1: a hole in subjectTypesSupported is not filled from the prototype', async () => {
    const config = untyped({
      ...identityConfig(),
      issuers: [issuerConfig({ person: { claim: 'sub' }, publicSubjects: true })],
      issuerMetadata: { [DEFAULT_ISSUER]: { subjectTypesSupported: sparse(['pairwise'], 2) } },
    });
    const error = await polluted('1', 'public', () => thrown(() => snapshotIdentityConfig(config, ENFORCE)));
    expect(error?.message).toContain(JSON.stringify(DEFAULT_ISSUER));
  });
});

/** `items` followed by holes up to `length`. */
function sparse<T>(items: T[], length: number): T[] {
  const list = [...items];
  list.length = length;
  return list;
}

// ─── W3-L2: byte limits on identity values (QA wave 3) ───

describe('W3-L2: every identity value is capped at 256 UTF-8 bytes', () => {
  /** 256 bytes in 128 characters, and one byte more. */
  const AT_LIMIT = 'é'.repeat(128);
  const OVER_LIMIT = `${AT_LIMIT}a`;

  it('W3-L2: the limit counts UTF-8 bytes, not characters', () => {
    expect(Buffer.byteLength(AT_LIMIT, 'utf8')).toBe(256);
    expect(Buffer.byteLength(OVER_LIMIT, 'utf8')).toBe(257);
  });

  it('IM-3: a hop iss over 256 bytes refuses the token (W3-L2)', async () => {
    const at = await map(toVerifiedToken(issuerA, { act: { sub: 'agent-1', iss: AT_LIMIT } }));
    expect(at!.delegation).toEqual([{ subject: 'agent-1', issuer: AT_LIMIT }]);
    expect(await map(toVerifiedToken(issuerA, { act: { sub: 'agent-1', act: { sub: 'agent-2', iss: OVER_LIMIT } } }))).toBeNull();
  });

  it('IM-6: a tenant label over 256 bytes refuses the token (W3-L2)', async () => {
    expect((await map(toVerifiedToken(issuerA, { tid: AT_LIMIT })))!.tenant).toBe(`corp/${AT_LIMIT}`);
    expect(await map(toVerifiedToken(issuerA, { tid: OVER_LIMIT }))).toBeNull();
  });

  it('IM-5: a person claim over 256 bytes refuses the token (W3-L2)', async () => {
    expect((await map(toVerifiedToken(issuerA, { oid: AT_LIMIT })))!.userKey).toBe(JSON.stringify([DEFAULT_ISSUER, AT_LIMIT]));
    expect(await map(toVerifiedToken(issuerA, { oid: OVER_LIMIT }))).toBeNull();
  });

  it('IM-5: a PersonResolver answer over 256 bytes refuses the token with one warning that has no values (W3-L2)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const identityFor = (answer: string) =>
      mappingIdentity([issuerConfig({ person: { resolver: () => answer, version: 'dir-v1' } })]);
    const token = toVerifiedToken(issuerA);
    expect((await map(token, 'mcp', identityFor(AT_LIMIT)))!.userKey).toBe(JSON.stringify([DEFAULT_ISSUER, AT_LIMIT]));
    expect(warn).not.toHaveBeenCalled();
    expect(await map(token, 'mcp', identityFor(OVER_LIMIT))).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(line).toContain('256 bytes');
    expect(line).not.toContain('é');
    expect(line).not.toContain('\n');
    for (const value of claimValues(token)) expect(line).not.toContain(value);
  });

  it('IM-1: a client ID over 256 bytes refuses the token (W3-L2)', async () => {
    expect((await map(toVerifiedToken(issuerA, {}, { clientId: AT_LIMIT })))!.clientId).toBe(AT_LIMIT);
    expect(await map(toVerifiedToken(issuerA, {}, { clientId: OVER_LIMIT }))).toBeNull();
  });

  it('IM-7: an allowlisted claim value over 256 bytes refuses the token, never dropped or cut (W3-L2)', async () => {
    const identity = mappingIdentity([issuerConfig({ claims: ['dept', 'level'] })]);
    const at = await map(toVerifiedToken(issuerA, { dept: AT_LIMIT, level: 2 ** 53 - 1 }), 'mcp', identity);
    expect(at!.claims).toEqual({ dept: AT_LIMIT, level: 2 ** 53 - 1 });
    expect(await map(toVerifiedToken(issuerA, { dept: OVER_LIMIT }), 'mcp', identity)).toBeNull();
  });

  it('IM-7: an over-limit value in a claim that is not allowlisted is ignored (W3-L2)', async () => {
    const identity = mappingIdentity([issuerConfig({ claims: ['dept'] })]);
    expect(await map(toVerifiedToken(issuerA, { dept: 'finance', note: OVER_LIMIT }), 'mcp', identity)).not.toBeNull();
  });

  it('IM-5: the PersonResolver is not called when an allowlisted claim is over the limit (W3-L2)', async () => {
    const resolver = vi.fn<PersonResolver>(() => 'p');
    const identity = mappingIdentity([issuerConfig({ claims: ['dept'], person: { resolver, version: '1' } })]);
    expect(await map(toVerifiedToken(issuerA, { dept: OVER_LIMIT }), 'mcp', identity)).toBeNull();
    expect(resolver).not.toHaveBeenCalled();
  });
});

// ─── IM-9: configured role mapping (D-17-27) ───

describe('IM-9: configured role mapping', () => {
  const ROLES = snapshotRoleConfig(
    {
      support: { tools: ['list_invoices'] },
      finance: { inherits: ['support'], tools: ['refund_payment'] },
      admin: { tools: '*' },
    },
    ['list_invoices', 'refund_payment'],
    { mode: 'enforce' },
  ) as RoleConfig;
  const ALLOWLIST: ReadonlySet<string> = new Set(['dept', 'level', 'contractor']);
  const IDENTITY_WITH_CLAIMS = mappingIdentity([
    issuerConfig({ claims: ['dept', 'level', 'contractor'] }),
    issuerConfig({ issuer: ISSUER_B, namespace: 'b', claims: ['dept'] }),
  ]);

  /** A verified principal from a kit token; the claims override the kit defaults. */
  async function principal(claims: Record<string, unknown> = {}, from: TestIssuer = issuerA): Promise<Principal> {
    const mapped = await map(toVerifiedToken(from, claims), 'mcp', IDENTITY_WITH_CLAIMS);
    expect(mapped).not.toBeNull();
    return mapped!;
  }

  function mapping(rules: readonly RoleMappingRule[] | RoleMapping | undefined, roles: RoleConfig | undefined = ROLES): RoleMapping {
    return createRoleMapping(rules, { roles, allowlistedClaims: ALLOWLIST });
  }

  it('IM-9: a rule matches on issuer', async () => {
    const roleOf = mapping([{ when: { issuer: DEFAULT_ISSUER }, role: 'support' }]);
    expect(roleOf(await principal())).toBe('support');
    expect(roleOf(await principal({}, issuerB))).toBeUndefined();
  });

  it('IM-9: a rule matches on the canonical tenant', async () => {
    const roleOf = mapping([{ when: { tenant: 'corp/tenant-1' }, role: 'support' }]);
    expect(roleOf(await principal())).toBe('support');
    expect(roleOf(await principal({ tid: 'tenant-2' }))).toBeUndefined();
    // The same label from another namespace is another tenant (RT-24).
    expect(roleOf(await principal({}, issuerB))).toBeUndefined();
  });

  it('IM-9: a rule matches on subject', async () => {
    const roleOf = mapping([{ when: { subject: 'user-1' }, role: 'support' }]);
    expect(roleOf(await principal())).toBe('support');
    expect(roleOf(await principal({ sub: 'user-2' }))).toBeUndefined();
  });

  it('IM-9: scopesAll needs every listed scope', async () => {
    const roleOf = mapping([{ when: { scopesAll: ['mcp', 'finance'] }, role: 'finance' }]);
    expect(roleOf(await principal({ scope: 'mcp finance read' }))).toBe('finance');
    expect(roleOf(await principal({ scope: 'mcp' }))).toBeUndefined();
    expect(roleOf(await principal({ scope: 'finance' }))).toBeUndefined();
  });

  it('IM-9: scopesAny needs at least one listed scope', async () => {
    const roleOf = mapping([{ when: { scopesAny: ['finance', 'admin'] }, role: 'finance' }]);
    expect(roleOf(await principal({ scope: 'mcp admin' }))).toBe('finance');
    expect(roleOf(await principal({ scope: 'mcp read' }))).toBeUndefined();
  });

  it('IM-9: allowlisted claims match by exact equality, type included', async () => {
    const roleOf = mapping([{ when: { claims: { dept: 'finance', level: 3, contractor: false } }, role: 'finance' }]);
    expect(roleOf(await principal({ dept: 'finance', level: 3, contractor: false }))).toBe('finance');
    expect(roleOf(await principal({ dept: 'Finance', level: 3, contractor: false }))).toBeUndefined();
    expect(roleOf(await principal({ dept: 'finance', level: '3', contractor: false }))).toBeUndefined();
    expect(roleOf(await principal({ dept: 'finance', level: 3, contractor: 'false' }))).toBeUndefined();
    expect(roleOf(await principal({ dept: 'finance', level: 3 }))).toBeUndefined();
  });

  it('IM-9: every condition in a rule must hold', async () => {
    const roleOf = mapping([{ when: { issuer: DEFAULT_ISSUER, scopesAll: ['finance'], claims: { dept: 'finance' } }, role: 'finance' }]);
    expect(roleOf(await principal({ scope: 'finance', dept: 'finance' }))).toBe('finance');
    expect(roleOf(await principal({ scope: 'finance', dept: 'support' }))).toBeUndefined();
    expect(roleOf(await principal({ scope: 'mcp', dept: 'finance' }))).toBeUndefined();
  });

  it('IM-9: the first matching rule wins', async () => {
    const roleOf = mapping([
      { when: { issuer: DEFAULT_ISSUER, scopesAll: ['mcp:finance'] }, role: 'finance' },
      { when: { issuer: DEFAULT_ISSUER }, role: 'support' },
      { when: {}, role: 'admin' },
    ]);
    expect(roleOf(await principal({ scope: 'mcp mcp:finance' }))).toBe('finance');
    expect(roleOf(await principal())).toBe('support');
    expect(roleOf(await principal({}, issuerB))).toBe('admin');
  });

  it('IM-9: a principal no rule places gets no role (default deny)', async () => {
    expect(mapping([{ when: { issuer: ISSUER_C }, role: 'admin' }])(await principal())).toBeUndefined();
    expect(mapping([])(await principal())).toBeUndefined();
    expect(mapping(undefined)(await principal())).toBeUndefined();
  });

  it('IM-9: when: {} matches every verified principal, but configured rules never place a static principal', async () => {
    const roleOf = mapping([{ when: {}, role: 'support' }]);
    expect(roleOf(await principal())).toBe('support');
    const fixed = createStaticPrincipal({ issuer: 'static', subject: 'stdio', tenant: 'local', userKey: 'k', role: 'admin' });
    expect(roleOf(fixed)).toBeUndefined();
  });

  it('IM-9: principal fields are read as own properties only', async () => {
    const roleOf = mapping([{ when: { issuer: DEFAULT_ISSUER, claims: { dept: 'finance' } }, role: 'finance' }]);
    const real = await principal({ dept: 'finance' });
    const { issuer: _ownIssuer, ...withoutIssuer } = real;
    const inheritedIssuer = Object.freeze(Object.assign(Object.create({ issuer: DEFAULT_ISSUER }), withoutIssuer));
    expect(roleOf(inheritedIssuer as Principal)).toBeUndefined();
    const inheritedClaim = { ...real, claims: Object.create({ dept: 'finance' }) } as Principal;
    expect(roleOf(inheritedClaim)).toBeUndefined();
    expect(roleOf(real)).toBe('finance');
  });

  it('IM-9: a principal from a custom resolver without claims, or with malformed scopes, matches no claim or scope rule', async () => {
    const real = await principal({ scope: 'finance', dept: 'finance' });
    const { claims: _claims, ...withoutClaims } = real;
    const byClaim = mapping([{ when: { claims: { dept: 'finance' } }, role: 'finance' }]);
    const byScope = mapping([{ when: { scopesAny: ['finance'] }, role: 'finance' }]);
    expect(byClaim(real)).toBe('finance');
    expect(byClaim(Object.freeze(withoutClaims) as Principal)).toBeUndefined();
    expect(byScope(real)).toBe('finance');
    expect(byScope(Object.freeze({ ...real, scopes: 'finance' }) as unknown as Principal)).toBeUndefined();
    const sparseScopes = ['mcp'];
    sparseScopes.length = 2;
    const withHole = Object.freeze({ ...real, scopes: sparseScopes }) as Principal;
    expect(await polluted('1', 'finance', () => byScope(withHole))).toBeUndefined();
  });

  it('IM-9: changing the rules after creation has no effect', async () => {
    const scopes = ['finance'];
    const claims: Record<string, string | number | boolean> = { dept: 'finance' };
    const when: { issuer?: string; scopesAll?: readonly string[]; claims?: Record<string, string | number | boolean> } = {
      issuer: DEFAULT_ISSUER,
      scopesAll: scopes,
      claims,
    };
    const rule = { when, role: 'finance' };
    const rules: RoleMappingRule[] = [rule];
    const roleOf = mapping(rules);
    const target = await principal({ scope: 'finance', dept: 'finance' });

    rules.unshift({ when: {}, role: 'admin' });
    rule.role = 'admin';
    when.issuer = ISSUER_C;
    scopes.push('never');
    claims.dept = 'other';

    expect(roleOf(target)).toBe('finance');
    expect(Object.isFrozen(roleOf)).toBe(true);
  });

  it('IM-9: a function RoleMapping is used as given', async () => {
    const roleOf = mapping((p) => (p.subject === 'user-1' ? 'finance' : 'support'));
    expect(roleOf(await principal())).toBe('finance');
    expect(roleOf(await principal({ sub: 'user-2' }))).toBe('support');
  });

  it.each([
    ['an unknown role', () => 'ghost'],
    ['an Object.prototype member name', () => 'constructor'],
    ['a number', () => 5],
    ['null', () => null],
    ['a promise', async () => 'finance'],
  ])('IM-9: a function RoleMapping that returns %s gives no role, with one warning', async (_label, fn) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const roleOf = mapping(fn as unknown as RoleMapping);
    const target = await principal();
    expect(roleOf(target)).toBeUndefined();
    expect(roleOf(target)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).not.toContain('user-1');
  });

  it('IM-9: a function RoleMapping that throws gives no role, with one warning that has no values', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const roleOf = mapping(() => {
      throw new Error('no role for user-1');
    });
    const target = await principal();
    expect(roleOf(target)).toBeUndefined();
    expect(roleOf(target)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(line.startsWith('MCPack: ')).toBe(true);
    expect(line).not.toContain('user-1');
  });

  // Startup refusals

  it.each([
    ['an unknown role', [{ when: {}, role: 'ghost' }], '"ghost"'],
    ['the role constructor', [{ when: {}, role: 'constructor' }], 'Object.prototype'],
    ['the role __proto__', [{ when: {}, role: '__proto__' }], 'Object.prototype'],
    ['the role toString', [{ when: {}, role: 'toString' }], 'Object.prototype'],
    ['a claim outside the allowlist', [{ when: { claims: { secret: 'x' } }, role: 'support' }], '"secret"'],
    ['an Object.prototype member as a claim', [{ when: { claims: { constructor: 'x' } }, role: 'support' }], 'Object.prototype'],
    ['an unknown key in when', [{ when: { scope: 'mcp' }, role: 'support' }], '"scope"'],
    ['an unknown key in a rule', [{ when: {}, role: 'support', roles: ['admin'] }], '"roles"'],
    ['a rule that is not an object', ['support'], 'config.roleMapping[0]'],
    ['a rule without when', [{ role: 'support' }], 'Use when: {} to match every verified caller'],
    ['when that is not an object', [{ when: 'always', role: 'support' }], 'when'],
    ['an empty role', [{ when: {}, role: '' }], 'role'],
    ['a numeric role', [{ when: {}, role: 1 }], 'role'],
    ['an empty issuer', [{ when: { issuer: '' }, role: 'support' }], 'issuer'],
    ['a numeric tenant', [{ when: { tenant: 1 }, role: 'support' }], 'tenant'],
    ['an empty subject', [{ when: { subject: '' }, role: 'support' }], 'subject'],
    ['an empty scopesAll', [{ when: { scopesAll: [] }, role: 'support' }], 'scopesAll'],
    ['an empty scopesAny', [{ when: { scopesAny: [] }, role: 'support' }], 'scopesAny'],
    ['scopesAll that is a string', [{ when: { scopesAll: 'mcp' }, role: 'support' }], 'scopesAll'],
    ['a scope that is empty', [{ when: { scopesAny: ['mcp', ''] }, role: 'support' }], 'scopesAny'],
    ['empty claims', [{ when: { claims: {} }, role: 'support' }], 'claims'],
    ['claims that are an array', [{ when: { claims: ['dept'] }, role: 'support' }], 'claims'],
    ['a claim value that is an object', [{ when: { claims: { dept: { eq: 'x' } } }, role: 'support' }], '"dept"'],
    ['a claim value that is NaN', [{ when: { claims: { level: Number.NaN } }, role: 'support' }], '"level"'],
    ['a hole in the rules', [{ when: {}, role: 'support' }, , { when: {}, role: 'admin' }], 'config.roleMapping[1]'],
    ['rules that are an object', { when: {}, role: 'support' }, 'config.roleMapping'],
    ['rules that are a string', 'support', 'config.roleMapping'],
  ])('IM-9: a mapping with %s is refused at startup', (_label, rules, fragment) => {
    refusal(() => mapping(rules as unknown as RoleMappingRule[]), fragment);
  });

  it('IM-9: rules or a function with no roles (allowAll) are refused at startup', async () => {
    const allowAll = { roles: undefined, allowlistedClaims: ALLOWLIST };
    refusal(() => createRoleMapping([{ when: {}, role: 'support' }], allowAll), 'allowAll');
    refusal(() => createRoleMapping(() => 'support', allowAll), 'allowAll');
    expect(createRoleMapping(undefined, allowAll)(await principal())).toBeUndefined();
  });

  it('IM-9: allowlistedClaims must be a Set and roles an object', () => {
    refusal(
      () => createRoleMapping([], { roles: ROLES, allowlistedClaims: ['dept'] as unknown as ReadonlySet<string> }),
      'allowlistedClaims',
    );
    refusal(() => createRoleMapping([], { roles: 'admin' as unknown as RoleConfig, allowlistedClaims: ALLOWLIST }), 'roles');
  });
});

// ─── IM-10: the identity limits on the token mapping (draft §7, 20-07a) ───

describe('IM-10: a token whose principal would be over an identity limit is refused (draft §7)', () => {
  /** n scopes named s0, s1, …. */
  const numbered = (n: number): string[] => Array.from({ length: n }, (_, i) => `s${i}`);
  /** 20 scopes whose JSON is exactly `bytes` long: 19 of 200 bytes, and the last padded. */
  const jsonOf = (bytes: number): string[] => {
    const head = Array.from({ length: 19 }, () => 'x'.repeat(200));
    const last = 'y'.repeat(bytes - Buffer.byteLength(JSON.stringify([...head, '']), 'utf8'));
    return [...head, last];
  };
  const OVER: ReadonlyArray<readonly [string, string[]]> = [
    ['129 scopes', numbered(129)],
    ['a 257-byte scope', ['mcp', 'a'.repeat(255) + '\u00e9']],
    ['4,097 bytes of scopes as JSON', jsonOf(4097)],
  ];
  const AT: ReadonlyArray<readonly [string, string[]]> = [
    ['128 scopes', numbered(128)],
    ['a 256-byte scope', ['mcp', 'a'.repeat(254) + '\u00e9']],
    ['4,096 bytes of scopes as JSON', jsonOf(4096)],
  ];

  /** The signed operator line for `issuer` (display-escaped). */
  const lineFor = (issuer: string): string =>
    `MCPack: a token from issuer "${issuer.replace(/\\/g, '\\\\')}" was refused: its principal is over MCPack's identity limits ` +
    '(PERSISTED_LIMITS; most often its scopes: more than 128 scopes, a scope over 256 bytes, or more than 4,096 bytes of scopes as JSON; ' +
    "or a long issuer URL, with which the token's tenant, subject and client ID take quotaKey over 2,048 bytes). " +
    "Check what this issuer puts in access tokens for this server's audiences (the MCP endpoint and the approver endpoint).";

  /** Every operator line this test printed. */
  const quietWarn = () => vi.spyOn(console, 'warn').mockImplementation(() => undefined);

  it('IM-10: at each scope limit a token maps, at both endpoints; one over, it is refused at both', async () => {
    quietWarn();
    expect(JSON.stringify(jsonOf(4096))).toHaveLength(4096);
    for (const [label, scopes] of AT) {
      for (const endpoint of ['mcp', 'approver'] as const) {
        const aud = endpoint === 'mcp' ? AUDIENCE_MCP : AUDIENCE_APPROVER;
        const principal = await map(toVerifiedToken(issuerA, {}, { scopes, aud }), endpoint);
        expect(principal?.scopes, `${label} at ${endpoint}`).toEqual(scopes);
      }
    }
    for (const [label, scopes] of OVER) {
      for (const endpoint of ['mcp', 'approver'] as const) {
        const aud = endpoint === 'mcp' ? AUDIENCE_MCP : AUDIENCE_APPROVER;
        expect(await map(toVerifiedToken(issuerA, {}, { scopes, aud }), endpoint), `${label} at ${endpoint}`).toBeNull();
      }
    }
  });

  it('IM-10: the operator line is printed once per issuer, over three such tokens at both endpoints together', async () => {
    const warn = quietWarn();
    const d = 'https://issuer-d.test.invalid';
    const e = 'https://issuer-e.test.invalid';
    const identity = mappingIdentity([issuerConfig({ issuer: d }), issuerConfig({ issuer: e, namespace: 'other' })]);
    for (const kitIssuer of [new TestIssuer({ issuer: d }), new TestIssuer({ issuer: e })]) {
      for (const [i, [, scopes]] of OVER.entries()) {
        const endpoint = i === 1 ? 'approver' : 'mcp';
        const aud = endpoint === 'mcp' ? AUDIENCE_MCP : AUDIENCE_APPROVER;
        expect(await map(toVerifiedToken(kitIssuer, {}, { scopes, aud }), endpoint, identity)).toBeNull();
      }
    }
    expect(warn.mock.calls.map((call) => call[0])).toEqual([lineFor(d), lineFor(e)]);
  });

  it('IM-10: the PersonResolver is never asked about a token over the scope limits', async () => {
    quietWarn();
    const resolver = vi.fn<PersonResolver>(() => 'person-1');
    const identity = mappingIdentity([issuerConfig({ person: { resolver, version: 'v1' } })]);
    for (const [, scopes] of OVER) expect(await map(toVerifiedToken(issuerA, {}, { scopes }), 'mcp', identity)).toBeNull();
    expect(resolver).not.toHaveBeenCalled();
  });

  it('IM-10: a configured issuer of 2,049 bytes has every token refused, and the line names it, display-escaped', async () => {
    const warn = quietWarn();
    const prefix = 'https://issuer-long.test.invalid/a\\b/';
    const long = prefix + 'p'.repeat(2049 - prefix.length);
    expect(Buffer.byteLength(long, 'utf8')).toBe(2049);
    const identity = mappingIdentity([issuerConfig({ issuer: long })]);
    const kitIssuer = new TestIssuer({ issuer: long });
    expect(await map(toVerifiedToken(kitIssuer), 'mcp', identity)).toBeNull();
    expect(await map(toVerifiedToken(kitIssuer, {}, { aud: AUDIENCE_APPROVER }), 'approver', identity)).toBeNull();
    expect(warn.mock.calls.map((call) => call[0])).toEqual([lineFor(long)]);
    expect(String(warn.mock.calls[0]![0])).toContain('a\\\\b');
    // A long issuer within the limits still maps: its keys stay within principalKeyBytes.
    const fine = prefix + 'p'.repeat(1500 - prefix.length);
    const principal = await map(toVerifiedToken(new TestIssuer({ issuer: fine })), 'mcp', mappingIdentity([issuerConfig({ issuer: fine })]));
    expect(principal?.issuer).toBe(fine);
  });

  it('IM-10: a quotaKey or userKey that JSON escaping grows past 2,048 bytes refuses the token, with the line', async () => {
    const warn = quietWarn();
    // 256 control characters are 256 bytes in the subject and the client ID, and 1,536 each in the JSON quotaKey.
    const controls = '\u0001'.repeat(256);
    const f = 'https://issuer-f.test.invalid';
    const fIssuer = new TestIssuer({ issuer: f });
    const fIdentity = mappingIdentity([issuerConfig({ issuer: f })]);
    expect(await map(toVerifiedToken(fIssuer, { sub: controls }, { clientId: controls }), 'mcp', fIdentity)).toBeNull();
    // Each alone stays within: 1,536 + the rest.
    expect((await map(toVerifiedToken(fIssuer, { sub: controls }), 'mcp', fIdentity))?.quotaKey.length).toBeLessThanOrEqual(2048);
    // The person key: a 600-byte issuer and a person value of 256 control characters.
    const g = `https://issuer-g.test.invalid/${'q'.repeat(570)}`;
    const gIdentity = mappingIdentity([issuerConfig({ issuer: g })]);
    expect(await map(toVerifiedToken(new TestIssuer({ issuer: g }), { oid: controls }), 'mcp', gIdentity)).toBeNull();
    expect(warn.mock.calls.map((call) => call[0])).toEqual([lineFor(f), lineFor(g)]);
  });

  it('IM-10 (20-RV-2, n1): with the longest tenant (a 32-byte namespace and a 256-byte label), subject and client ID, none escaped, an issuer of 1,234 bytes maps and one of 1,235 has the token refused (1,491 and 1,492 with a single tenant): its quotaKey would be 2,049 bytes', async () => {
    const warn = quietWarn();
    const namespace = 'n'.repeat(32);
    const prefix = 'https://issuer-n1.test.invalid/';
    const issuerOf = (bytes: number): string => prefix + 'p'.repeat(bytes - prefix.length);
    const longest = { tid: 't'.repeat(256), sub: 's'.repeat(256) };
    const clientId = 'c'.repeat(256);
    const mapWith = (issuer: string, claims: Record<string, unknown> = longest) =>
      map(toVerifiedToken(new TestIssuer({ issuer }), claims, { clientId }), 'mcp', mappingIdentity([issuerConfig({ issuer, namespace })]));
    // quotaKey = JSON.stringify([issuer, tenant, subject, clientId]): the issuer, 289 + 256 + 256 bytes, and 13 of JSON.
    const at = await mapWith(issuerOf(1_234));
    expect(Buffer.byteLength(at!.issuer, 'utf8')).toBe(1_234);
    expect(Buffer.byteLength(at!.quotaKey, 'utf8')).toBe(1_234 + 289 + 256 + 256 + 13);
    expect(Buffer.byteLength(at!.quotaKey, 'utf8')).toBe(PERSISTED_LIMITS.principalKeyBytes);
    const over = issuerOf(1_235);
    expect(await mapWith(over)).toBeNull();
    // A subject one byte shorter leaves room for the longer issuer.
    expect(Buffer.byteLength((await mapWith(over, { ...longest, sub: 's'.repeat(255) }))!.quotaKey, 'utf8')).toBe(2_048);
    // An issuer whose tenant is its namespace (at most 32 bytes): 1,491 bytes map, 1,492 don't.
    const single = (issuer: string) =>
      map(toVerifiedToken(new TestIssuer({ issuer }), longest, { clientId }), 'mcp', mappingIdentity([issuerConfig({ issuer, namespace, tenant: 'single' })]));
    expect(Buffer.byteLength((await single(issuerOf(1_491)))!.quotaKey, 'utf8')).toBe(2_048);
    const overSingle = issuerOf(1_492);
    expect(await single(overSingle)).toBeNull();
    expect(warn.mock.calls.map((call) => call[0])).toEqual([lineFor(over), lineFor(overSingle)]);
  });

  it('IM-10: the mapped principal is admitted when it is made, and passes the check again as it is', async () => {
    const principal = await map(toVerifiedToken(issuerA, { act: actChain(2) }));
    expect(isAdmittedPrincipal(principal)).toBe(true);
    expect(admitPrincipal(principal)).toBe(principal);
  });
});
