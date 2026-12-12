/**
 * The identity hook for both endpoints (D-17-17, D-17-21, D-17-22): tests IA-1
 * to IA-6, the fixed 401 refusal (never a 500, Pitfall 6), and identity only
 * from a verified token or the static principal (R-21).
 *
 * Tokens are minted per run by the test identity kit and verified for real by
 * the OIDC adapter over the kit's loopback issuer server (discovery + JWKS).
 * No token is recorded.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OAuthError, OAuthErrorCode, bearerAuthChallengeResponse } from '@modelcontextprotocol/server';
import * as kit from './support/identity-kit.js';
import {
  AUDIENCE_APPROVER,
  AUDIENCE_MCP,
  actChain,
  startIssuerServer,
  toVerifiedToken,
} from './support/identity-kit.js';
import type { IssuerServer, TestIssuer } from './support/identity-kit.js';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import type { OidcVerifierOptions } from '../packages/mcpack-oidc/src/index.js';
import { snapshotIdentityConfig } from '../src/identity/config.js';
import type { IdentityConfig, IdentitySnapshot, StaticPrincipalConfig, TrustedIssuerConfig } from '../src/identity/config.js';
import { createIdentityRuntime } from '../src/identity/resolver.js';
import type { IdentityRuntime } from '../src/identity/resolver.js';
import type { IdentityResolver, Principal } from '../src/contracts.js';

const ENFORCE = { mode: 'enforce' } as const;
const INVALID = 'The access token is invalid.';
const STATIC: StaticPrincipalConfig = {
  issuer: 'static',
  subject: 'stdio',
  tenant: 'local',
  userKey: JSON.stringify(['static', 'stdio']),
  role: 'reader',
};

let server: IssuerServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.restoreAllMocks();
});

interface Setup {
  a: TestIssuer;
  b: TestIssuer;
  identity: IdentitySnapshot;
  runtime: IdentityRuntime;
  clock: { now: () => number; advance(ms: number): void };
}

/**
 * Two loopback issuers in namespaces `a` and `b`, both naming tenants by `tid`
 * and people by `oid`, verified by the real OIDC adapter for both audiences.
 */
async function setup(
  overrides: { identity?: Partial<IdentityConfig>; issuer?: Partial<TrustedIssuerConfig>; verifier?: Partial<OidcVerifierOptions> } = {},
): Promise<Setup> {
  server = await startIssuerServer();
  const a = server.addIssuer('a');
  const b = server.addIssuer('b');
  let t = Date.now();
  const clock = { now: () => t, advance: (ms: number) => void (t += ms) };
  const verifier = await createOidcVerifier({
    issuers: [a, b].map((kitIssuer) => ({ issuer: kitIssuer.issuer, audiences: [AUDIENCE_MCP, AUDIENCE_APPROVER] })),
    allowInsecureLocalhost: true,
    now: clock.now,
    ...overrides.verifier,
  });
  const trusted = (kitIssuer: TestIssuer, namespace: string): TrustedIssuerConfig => ({
    issuer: kitIssuer.issuer,
    namespace,
    tenant: { claim: 'tid' },
    person: { claim: 'oid' },
    ...overrides.issuer,
  });
  const identity = snapshotIdentityConfig(
    {
      issuers: [trusted(a, 'a'), trusted(b, 'b')],
      resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER },
      verifier,
      ...overrides.identity,
    },
    ENFORCE,
  );
  return { a, b, identity, runtime: createIdentityRuntime(identity, ENFORCE), clock };
}

const bearer = (token: string): string => `Bearer ${token}`;

/** The rejection of `pending`: MCPack's own OAuthError(InvalidToken) with the one fixed text, answered as 401. */
async function expectRefused(pending: Promise<unknown>): Promise<OAuthError> {
  const error = await pending.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(OAuthError);
  expect((error as OAuthError).code).toBe(OAuthErrorCode.InvalidToken);
  expect((error as OAuthError).message).toBe(INVALID);
  expect(bearerAuthChallengeResponse(error).status).toBe(401);
  return error as OAuthError;
}

// ─── IA-1 ───

describe('IA-1: approver principals carry what Phase 18 compares', () => {
  it('IA-1: an approver-audience token gives a principal with person key, tenant, client ID, issuer, subject and delegation', async () => {
    const { a, runtime } = await setup();
    const token = a.mint({ act: actChain(2, { issuerless: [1], issuer: a.issuer }) }, { aud: AUDIENCE_APPROVER });
    const principal = await runtime.authenticate('approver', bearer(token));
    expect(principal).toMatchObject({
      kind: 'verified',
      issuer: a.issuer,
      subject: 'user-1',
      clientId: 'app-a',
      tenant: 'a/tenant-1',
      userKey: JSON.stringify([a.issuer, 'person-1']),
      quotaKey: JSON.stringify([a.issuer, 'a/tenant-1', 'user-1', 'app-a']),
    });
    expect(principal.delegation).toEqual([{ subject: 'agent-1', issuer: a.issuer }, { subject: 'agent-2' }]);
    expect(Object.hasOwn(principal.delegation[1]!, 'issuer')).toBe(false);
    expect(Object.isFrozen(principal)).toBe(true);
    expect(JSON.stringify(principal)).not.toContain(token);
  });

  it('IA-1: the same flow serves the mcp endpoint with its own audience', async () => {
    const { a, runtime } = await setup();
    const principal = await runtime.authenticate('mcp', bearer(a.mint()));
    expect(principal.tenant).toBe('a/tenant-1');
  });
});

// ─── IA-2, IA-3: per-endpoint audiences ───

describe('IA-2 and IA-3: each endpoint accepts only its own audience (AP-6, RT-19)', () => {
  it('IA-2: an agent-audience token is refused at the approver endpoint', async () => {
    const { a, runtime } = await setup();
    await expectRefused(runtime.authenticate('approver', bearer(a.mint({}, { aud: AUDIENCE_MCP }))));
  });

  it('IA-2: an approver-audience token is refused at the agent endpoint', async () => {
    const { a, runtime } = await setup();
    await expectRefused(runtime.authenticate('mcp', bearer(a.mint({}, { aud: AUDIENCE_APPROVER }))));
  });

  it('IA-3: a token naming both audiences is refused at both endpoints', async () => {
    const { a, runtime } = await setup();
    const both = a.mint({}, { aud: [AUDIENCE_MCP, AUDIENCE_APPROVER] });
    await expectRefused(runtime.authenticate('mcp', bearer(both)));
    await expectRefused(runtime.authenticate('approver', bearer(both)));
  });
});

// ─── IA-4: the static principal never reaches the approver endpoint ───

describe('IA-4: the static principal at the hook', () => {
  it('IA-4: with only a static principal configured, the approver endpoint refuses', async () => {
    const runtime = createIdentityRuntime(snapshotIdentityConfig({ static: STATIC }, ENFORCE), ENFORCE);
    await expectRefused(runtime.authenticate('approver', undefined));
    await expectRefused(runtime.authenticate('approver', 'Bearer anything'));
    expect(await runtime.resolve({ transport: 'stdio', endpoint: 'approver' })).toBeNull();
    expect(await runtime.resolve({ transport: 'http', endpoint: 'approver' })).toBeNull();
  });

  it('IA-4: on stdio the mcp endpoint gets the static principal, from identity.static or opts.staticConfig', async () => {
    const fromIdentity = createIdentityRuntime(snapshotIdentityConfig({ static: STATIC }, ENFORCE), ENFORCE);
    const principal = await fromIdentity.resolve({ transport: 'stdio', endpoint: 'mcp' });
    expect(principal).toBe(fromIdentity.staticPrincipal);
    expect(principal).toMatchObject({ kind: 'static', subject: 'stdio', tenant: 'local' });
    expect(fromIdentity.staticRole).toBe('reader');

    const fromOpts = createIdentityRuntime(snapshotIdentityConfig(undefined, ENFORCE), {
      mode: 'enforce',
      staticConfig: { ...STATIC, role: 'writer' },
    });
    expect(fromOpts.staticRole).toBe('writer');
    expect((await fromOpts.resolve({ transport: 'stdio', endpoint: 'mcp' }))!.kind).toBe('static');
  });

  it('IA-4: opts.staticConfig wins over identity.static', () => {
    const runtime = createIdentityRuntime(snapshotIdentityConfig({ static: STATIC }, ENFORCE), {
      mode: 'enforce',
      staticConfig: { ...STATIC, subject: 'from-opts', role: 'writer' },
    });
    expect(runtime.staticPrincipal!.subject).toBe('from-opts');
    expect(runtime.staticRole).toBe('writer');
  });

  it('IA-4: without a static principal, nothing resolves without a token', async () => {
    const runtime = createIdentityRuntime(snapshotIdentityConfig(undefined, ENFORCE), ENFORCE);
    expect(runtime.staticPrincipal).toBeUndefined();
    expect(runtime.staticRole).toBeUndefined();
    expect(await runtime.resolve({ transport: 'stdio', endpoint: 'mcp' })).toBeNull();
  });

  it('IA-4: a malformed static configuration is refused when the runtime is created', () => {
    expect(() =>
      createIdentityRuntime(snapshotIdentityConfig(undefined, ENFORCE), {
        mode: 'enforce',
        staticConfig: { ...STATIC, tenant: 'not a tenant' },
      }),
    ).toThrow(/^MCPack: .*tenant/);
  });
});

// ─── IA-5: person key at the approver endpoint ───

describe('IA-5: the person key at the approver endpoint (AP-16 identity part)', () => {
  it('IA-5: a token missing its issuer person claim is refused at both endpoints', async () => {
    const { a, runtime } = await setup();
    await expectRefused(runtime.authenticate('approver', bearer(a.mint({}, { aud: AUDIENCE_APPROVER, omit: ['oid'] }))));
    await expectRefused(runtime.authenticate('mcp', bearer(a.mint({}, { omit: ['oid'] }))));
  });

  it('IA-5: two pairwise clients of one person get the same person key and different quota keys', async () => {
    const { a, runtime } = await setup();
    const first = await runtime.authenticate('approver', bearer(a.mintPairwise('person-42', 'app-a', { aud: AUDIENCE_APPROVER })));
    const second = await runtime.authenticate('approver', bearer(a.mintPairwise('person-42', 'app-b', { aud: AUDIENCE_APPROVER })));
    expect(first.subject).not.toBe(second.subject);
    expect(second.userKey).toBe(first.userKey);
    expect(first.userKey).toBe(JSON.stringify([a.issuer, 'person-42']));
    expect(second.quotaKey).not.toBe(first.quotaKey);
  });
});

// ─── IA-6: the kit's Phase 18 contract ───

describe('IA-6: the identity kit is stable for Phase 18', () => {
  it('IA-6: the kit exports the Phase 18 names', () => {
    expect(Object.keys(kit)).toEqual(
      expect.arrayContaining(['TestIssuer', 'startIssuerServer', 'actChain', 'toVerifiedToken', 'AUDIENCE_MCP', 'AUDIENCE_APPROVER']),
    );
    expect(typeof kit.TestIssuer).toBe('function');
    expect(typeof kit.startIssuerServer).toBe('function');
    expect(typeof kit.actChain).toBe('function');
    expect(typeof kit.toVerifiedToken).toBe('function');
    expect(kit.AUDIENCE_MCP).toBe('https://gate.test.invalid/mcp');
    expect(kit.AUDIENCE_APPROVER).toBe('https://gate.test.invalid/approver');
  });

  it('IA-6: two namespaces, both audiences, then key rotation and retirement, end to end through authenticate', async () => {
    const { a, b, runtime, clock } = await setup({ verifier: { minRefetchIntervalMs: 1_000, maxKeyAgeMs: 5_000 } });

    // Two namespaces: the same tenant label is two tenants; both audiences work.
    const fromA = await runtime.authenticate('approver', bearer(a.mint({}, { aud: AUDIENCE_APPROVER })));
    const fromB = await runtime.authenticate('mcp', bearer(b.mint()));
    expect(fromA.tenant).toBe('a/tenant-1');
    expect(fromB.tenant).toBe('b/tenant-1');

    // Rotation: a token signed with the new key is accepted once the refetch interval has passed.
    const oldKeyToken = a.mint({}, { aud: AUDIENCE_APPROVER });
    const oldKid = a.activeKid;
    a.rotate();
    clock.advance(1_500);
    const rotated = await runtime.authenticate('approver', bearer(a.mint({}, { aud: AUDIENCE_APPROVER })));
    expect(rotated.issuer).toBe(a.issuer);

    // Retirement: the old key works until the cached key set is older than the maximum age, then never.
    a.retire(oldKid);
    expect((await runtime.authenticate('approver', bearer(oldKeyToken))).issuer).toBe(a.issuer);
    clock.advance(6_000);
    await expectRefused(runtime.authenticate('approver', bearer(oldKeyToken)));
    expect((await runtime.authenticate('approver', bearer(a.mint({}, { aud: AUDIENCE_APPROVER })))).issuer).toBe(a.issuer);
  });
});

// ─── Every refusal is one fixed OAuthError ───

describe('authenticate: every refusal is the same OAuthError(InvalidToken), never a 500', () => {
  it('a missing Authorization header is refused', async () => {
    const { runtime } = await setup();
    await expectRefused(runtime.authenticate('mcp', undefined));
    await expectRefused(runtime.authenticate('mcp', ''));
  });

  it('a non-Bearer scheme is refused', async () => {
    const { a, runtime } = await setup();
    await expectRefused(runtime.authenticate('mcp', `Basic ${a.mint()}`));
    await expectRefused(runtime.authenticate('mcp', 'Bearer'));
  });

  it('a verifier that throws a plain Error is refused, without its text', async () => {
    const verifier = {
      verifyAccessToken: async () => {
        throw new Error('database down for user-1');
      },
    };
    const runtime = createIdentityRuntime(
      snapshotIdentityConfig({ resources: { mcp: AUDIENCE_MCP }, verifier }, ENFORCE),
      ENFORCE,
    );
    const error = await expectRefused(runtime.authenticate('mcp', 'Bearer abc'));
    expect(error.message).not.toContain('database');
  });

  it('a PersonResolver that throws is refused', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { a, runtime } = await setup({
      issuer: {
        person: {
          resolver: () => {
            throw new Error('directory down');
          },
          version: 'v1',
        },
      },
    });
    await expectRefused(runtime.authenticate('mcp', bearer(a.mint())));
  });

  it('a mapping that returns null is refused (a verified token whose issuer is not trusted by the identity config)', async () => {
    // The verifier trusts both kit issuers; this identity configuration trusts only `a`.
    const { a, b, identity } = await setup();
    const onlyA = createIdentityRuntime(
      snapshotIdentityConfig(
        {
          issuers: [{ issuer: a.issuer, namespace: 'a', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
          resources: { mcp: AUDIENCE_MCP },
          verifier: identity.verifier!,
        },
        ENFORCE,
      ),
      ENFORCE,
    );
    await expectRefused(onlyA.authenticate('mcp', bearer(b.mint())));
    expect((await onlyA.authenticate('mcp', bearer(a.mint()))).issuer).toBe(a.issuer);
  });

  it('an endpoint with no configured audience, or no verifier, is refused', async () => {
    const { a, identity } = await setup();
    const mcpOnly = createIdentityRuntime(
      snapshotIdentityConfig({ resources: { mcp: AUDIENCE_MCP }, verifier: identity.verifier! }, ENFORCE),
      ENFORCE,
    );
    await expectRefused(mcpOnly.authenticate('approver', bearer(a.mint({}, { aud: AUDIENCE_APPROVER }))));
    const noVerifier = createIdentityRuntime(snapshotIdentityConfig({ resources: { mcp: AUDIENCE_MCP } }, ENFORCE), ENFORCE);
    await expectRefused(noVerifier.authenticate('mcp', bearer(a.mint())));
  });

  it('an endpoint name other than mcp or approver is refused', async () => {
    const { a, runtime } = await setup();
    await expectRefused(runtime.authenticate('admin' as 'mcp', bearer(a.mint())));
  });

  it('an expired token is refused', async () => {
    const { a, runtime } = await setup();
    await expectRefused(runtime.authenticate('mcp', bearer(a.mint({}, { ttlSeconds: -600 }))));
  });
});

// ─── A custom IdentityResolver ───

describe('authenticate and resolve with a custom IdentityResolver', () => {
  /** A setup whose identity uses `resolver` instead of the default mapping. */
  async function withResolver(resolver: IdentityResolver): Promise<Setup> {
    return setup({ identity: { resolver } });
  }

  it('its verified principal is used, after the token was verified for this endpoint', async () => {
    const seen: unknown[] = [];
    const custom: Principal = Object.freeze({
      kind: 'verified',
      issuer: 'https://custom.test.invalid',
      subject: 'custom-1',
      delegation: Object.freeze([]),
      scopes: Object.freeze(['mcp']),
      quotaKey: 'b',
      userKey: 'u',
    });
    const { a, runtime } = await withResolver((input) => {
      seen.push(input);
      return custom;
    });
    // A checked copy (draft §7), equal to the resolver's principal.
    expect(await runtime.authenticate('mcp', bearer(a.mint()))).toEqual(custom);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ transport: 'http', endpoint: 'mcp' });
    expect((seen[0] as { token: { clientId: string } }).token.clientId).toBe('app-a');
  });

  it("the token is still verified for this endpoint's own audience before a custom resolver sees it", async () => {
    const resolver = vi.fn<IdentityResolver>(() =>
      Object.freeze({
        kind: 'verified' as const,
        issuer: 'i',
        subject: 's',
        delegation: Object.freeze([]),
        scopes: Object.freeze([]),
        quotaKey: 'b',
        userKey: 'u',
      }),
    );
    const { a, runtime } = await withResolver(resolver);
    await expectRefused(runtime.authenticate('mcp', bearer(a.mint({}, { aud: AUDIENCE_APPROVER }))));
    await expectRefused(runtime.authenticate('approver', bearer(a.mint({}, { aud: AUDIENCE_MCP }))));
    expect(resolver).not.toHaveBeenCalled();
  });

  it.each([
    ['null', () => null],
    ['a static principal (static over HTTP is refused in enforce mode)', () =>
      Object.freeze({ kind: 'static', issuer: 's', subject: 's', delegation: Object.freeze([]), scopes: Object.freeze([]), quotaKey: 'b', userKey: 'u' })],
    ['an object that is not frozen, of another kind', () => ({ kind: 'admin', issuer: 'i', subject: 's', delegation: [], scopes: [], quotaKey: 'b', userKey: 'u' })],
    ['a frozen object of another kind', () =>
      Object.freeze({ kind: 'admin', issuer: 'i', subject: 's', delegation: Object.freeze([]), scopes: Object.freeze([]), quotaKey: 'b', userKey: 'u' })],
    ['a frozen principal without a subject', () =>
      Object.freeze({ kind: 'verified', issuer: 'i', delegation: Object.freeze([]), scopes: Object.freeze([]), quotaKey: 'b', userKey: 'u' })],
    ['a frozen principal with a non-array delegation', () =>
      Object.freeze({ kind: 'verified', issuer: 'i', subject: 's', delegation: 'none', scopes: Object.freeze([]), quotaKey: 'b', userKey: 'u' })],
    ['a throw', () => {
      throw new Error('resolver bug');
    }],
    ['a rejected promise', async () => {
      throw new Error('resolver bug');
    }],
  ])('a resolver answer that is %s is refused', async (_label, resolver) => {
    const { a, runtime } = await withResolver(resolver as unknown as IdentityResolver);
    await expectRefused(runtime.authenticate('mcp', bearer(a.mint())));
  });

  it('20-RV-2 (m8): a resolver answer that is a plain object, not frozen, within every limit is served as its checked, frozen copy', async () => {
    const answer = { kind: 'verified', issuer: 'i', subject: 's', delegation: [], scopes: [], quotaKey: 'b', userKey: 'u' };
    const { a, runtime } = await withResolver((() => answer) as unknown as IdentityResolver);
    const principal = await runtime.authenticate('mcp', bearer(a.mint()));
    expect(principal).toEqual(answer);
    expect(principal).not.toBe(answer);
    expect(Object.isFrozen(principal)).toBe(true);
  });

  it('resolve answers null, never a rejection, when a custom resolver throws', async () => {
    const runtime = createIdentityRuntime(
      snapshotIdentityConfig({ resolver: () => Promise.reject(new Error('resolver bug')) }, ENFORCE),
      ENFORCE,
    );
    await expect(runtime.resolve({ transport: 'stdio', endpoint: 'mcp' })).resolves.toBeNull();
  });

  it('a custom resolver is never asked about an unknown endpoint or transport', async () => {
    const resolver = vi.fn<IdentityResolver>(() => null);
    const runtime = createIdentityRuntime(snapshotIdentityConfig({ resolver }, ENFORCE), ENFORCE);
    const ask = (input: unknown) => runtime.resolve(input as Parameters<IdentityResolver>[0]);
    expect(await ask({ transport: 'stdio', endpoint: 'admin' })).toBeNull();
    expect(await ask({ transport: 'ws', endpoint: 'mcp' })).toBeNull();
    expect(resolver).not.toHaveBeenCalled();
  });

  it('on stdio a custom resolver may give the static principal, but never at the approver endpoint', async () => {
    const fixed = Object.freeze({
      kind: 'static' as const,
      issuer: 's',
      subject: 's',
      delegation: Object.freeze([]),
      scopes: Object.freeze([]),
      quotaKey: 'b',
      userKey: 'u',
    });
    const runtime = createIdentityRuntime(snapshotIdentityConfig({ resolver: () => fixed }, ENFORCE), ENFORCE);
    expect(await runtime.resolve({ transport: 'stdio', endpoint: 'mcp' })).toEqual(fixed);
    expect(await runtime.resolve({ transport: 'stdio', endpoint: 'approver' })).toBeNull();
  });
});

// ─── R-21: identity only from a token or the static principal ───

describe('R-21: no identity from anything but a verified token on HTTP', () => {
  it('R-21: resolve over HTTP without a token is null, even with a static principal and allowStaticOverHttp', async () => {
    const resolver = vi.fn<IdentityResolver>(() => null);
    const runtime = createIdentityRuntime(
      snapshotIdentityConfig({ static: STATIC, allowStaticOverHttp: true }, ENFORCE),
      ENFORCE,
    );
    expect(await runtime.resolve({ transport: 'http', endpoint: 'mcp' })).toBeNull();
    const custom = createIdentityRuntime(snapshotIdentityConfig({ resolver }, ENFORCE), ENFORCE);
    expect(await custom.resolve({ transport: 'http', endpoint: 'mcp' })).toBeNull();
    expect(resolver).not.toHaveBeenCalled();
  });

  it('R-21: resolve with a verified token maps it with the default resolver', async () => {
    const { a, runtime } = await setup();
    const principal = await runtime.resolve({ transport: 'http', endpoint: 'mcp', token: toVerifiedToken(a) });
    expect(principal!.tenant).toBe('a/tenant-1');
  });

  it.each([
    ['an unknown transport', { transport: 'ws', endpoint: 'mcp' }],
    ['an unknown endpoint', { transport: 'stdio', endpoint: 'admin' }],
    ['a non-object input', 'stdio'],
  ])('R-21: resolve with %s is null', async (_label, input) => {
    const runtime = createIdentityRuntime(snapshotIdentityConfig({ static: STATIC }, ENFORCE), ENFORCE);
    expect(await runtime.resolve(input as unknown as Parameters<IdentityResolver>[0])).toBeNull();
  });

  it('R-21: an inherited token is not read', async () => {
    const { a, runtime } = await setup();
    const input = Object.assign(Object.create({ token: toVerifiedToken(a) }), { transport: 'http', endpoint: 'mcp' });
    expect(await runtime.resolve(input)).toBeNull();
  });
});

// ─── Runtime shape ───

describe('the identity runtime', () => {
  it('serves the protected-resource metadata URL of each configured endpoint', async () => {
    const { runtime } = await setup();
    expect(runtime.resourceMetadataUrl('mcp')).toBe('https://gate.test.invalid/.well-known/oauth-protected-resource/mcp');
    expect(runtime.resourceMetadataUrl('approver')).toBe(
      'https://gate.test.invalid/.well-known/oauth-protected-resource/approver',
    );
    const mcpOnly = createIdentityRuntime(snapshotIdentityConfig({ resources: { mcp: AUDIENCE_MCP } }, ENFORCE), ENFORCE);
    expect(mcpOnly.resourceMetadataUrl('approver')).toBeUndefined();
    expect(mcpOnly.resourceMetadataUrl('admin' as 'mcp')).toBeUndefined();
  });

  it('is frozen, and refuses watch mode', () => {
    const runtime = createIdentityRuntime(snapshotIdentityConfig(undefined, ENFORCE), ENFORCE);
    expect(Object.isFrozen(runtime)).toBe(true);
    expect(() => createIdentityRuntime(snapshotIdentityConfig(undefined, ENFORCE), { mode: 'watch' as 'enforce' })).toThrow(
      /watch-only mode is not available yet/,
    );
  });
});
