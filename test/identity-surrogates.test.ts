/**
 * Lone (unpaired) UTF-16 surrogates in identity strings (19-FIX-identity-surrogates;
 * 19-FIX-surrogates decision 1).
 *
 * The edge refuses a lone surrogate in a request body, but some of the caller's
 * strings come from the verified token or from configuration, and they go into
 * every evidence record, which the journal's canonical JSON (RFC 8785) must encode:
 *
 * - a token with one in any identity string (subject, issuer, tenant label, a
 *   delegation hop, a scope, the client ID, the person value, an allowlisted
 *   claim) maps to no principal, so HTTP answers the same 401 as for any invalid
 *   token and writes no record;
 * - a custom `identity.resolver`'s principal with one is refused the same way;
 * - a static principal, `defaultRole`, a developer approver or a role-mapping
 *   rule's role with one is refused at startup with an `MCPack: …` message that
 *   names the field, never the value;
 * - a role a mapping function returns with one is no role (default deny), never a throw;
 * - a valid pair (an emoji) passes everywhere.
 *
 * Every surrogate here is written as a `\u` escape, never as a raw character.
 */
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { OAuthError } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { canonicalise, hasLoneSurrogate } from '../src/canonical.js';
import type { Principal, RoleMapping, VerifiedToken } from '../src/contracts.js';
import { snapshotIdentityConfig } from '../src/identity/config.js';
import type { PersonSource, StaticPrincipalConfig } from '../src/identity/config.js';
import { mapVerifiedToken } from '../src/identity/principal.js';
import { createIdentityRuntime } from '../src/identity/resolver.js';
import { createRoleMapping } from '../src/identity/role-mapping.js';
import { assemble, servingSurface, startAssembled } from '../src/serve.js';
import type { CallerEvidenceRecord } from '../src/state/store.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { MCPackConfig } from '../src/types.js';
import { AUDIENCE_APPROVER, AUDIENCE_MCP, DEFAULT_ISSUER, TestIssuer, startIssuerServer, toVerifiedToken } from './support/identity-kit.js';
import { createStdioPair } from './support/line-transport.js';

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  vi.restoreAllMocks();
});

const ENFORCE = { mode: 'enforce' } as const;
const EMOJI = '\ud83d\ude00';

/** One of each kind: a lone high, a lone low, a reversed pair, and half of an emoji. */
const LONES: readonly string[] = ['\ud800', '\udfff', '\udc00\ud800', 'x\ud83d'];

/** True when any string in `value`, key or value, holds a lone surrogate. */
function holdsLone(value: unknown): boolean {
  if (typeof value === 'string') return hasLoneSurrogate(value);
  if (typeof value !== 'object' || value === null) return false;
  return Object.entries(value).some(([key, item]) => hasLoneSurrogate(key) || holdsLone(item));
}

/** A spy on console.warn that prints nothing. */
const quietWarn = () => vi.spyOn(console, 'warn').mockImplementation(() => {});

// ─── The one detector ──────────────────────────────────────────────────────────

describe('hasLoneSurrogate: the one detector, shared with canonicalise', () => {
  it('finds a lone high or low surrogate anywhere, and nothing in a valid pair or around the range', () => {
    for (const lone of [...LONES, '\udbff', '\udc00', 'a\ud800b', '\ude00x', `${EMOJI}\udc00`, '\ud83d\ud83d\ude00']) {
      expect(hasLoneSurrogate(lone)).toBe(true);
      expect(() => canonicalise(lone)).toThrow(TypeError);
    }
    for (const fine of ['', 'alice', EMOJI, `a${EMOJI}b`, '\ud7ff', '\ue000', '\uffff', '\udbff\udfff', '\ud800\udc00']) {
      expect(hasLoneSurrogate(fine)).toBe(false);
      expect(canonicalise(fine)).toBe(JSON.stringify(fine));
    }
  });
});

// ─── Token → principal ─────────────────────────────────────────────────────────

/**
 * Token claims that put `value` into one identity string; every other claim is the
 * kit's default (`sub` user-1, `tid` tenant-1, `oid` person-1, `client_id` app-a,
 * `scope` mcp). `iss` is the trusted issuer's URL.
 */
const TOKEN_FIELDS: ReadonlyArray<readonly [string, (value: string, iss: string) => Record<string, unknown>]> = [
  ['the subject', (v) => ({ sub: `user${v}` })],
  ['the issuer', (v, iss) => ({ iss: `${iss}${v}` })],
  ['the tenant label', (v) => ({ tid: `tenant${v}` })],
  ['a delegation hop subject', (v) => ({ act: { sub: `agent${v}` } })],
  ['a delegation hop issuer', (v, iss) => ({ act: { sub: 'agent-1', iss: `${iss}${v}` } })],
  ['a later hop subject', (v) => ({ act: { sub: 'agent-1', act: { sub: `agent${v}` } } })],
  ['a scope', (v) => ({ scope: `mcp read${v}` })],
  ['the client ID', (v) => ({ client_id: `app${v}` })],
  ['the person value', (v) => ({ oid: `person${v}` })],
  ['an allowlisted claim', (v) => ({ dept: `finance${v}` })],
];

/** A trusted issuer config: tenants by `tid`, people by `oid` (or a resolver), `dept` allowlisted. */
function identityFor(issuer: string, person: PersonSource = { claim: 'oid' }) {
  return snapshotIdentityConfig(
    {
      issuers: [{ issuer, namespace: 'corp', tenant: { claim: 'tid' }, person, claims: ['dept'] }],
      resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER },
    },
    ENFORCE,
  );
}

describe('mapVerifiedToken: a lone surrogate in any identity string refuses the token', () => {
  const issuer = new TestIssuer();
  const IDENTITY = identityFor(DEFAULT_ISSUER);

  it('the kit\'s default token maps (the baseline)', async () => {
    expect(await mapVerifiedToken(toVerifiedToken(issuer, { dept: 'finance' }), 'mcp', IDENTITY)).not.toBeNull();
  });

  it.each(TOKEN_FIELDS)('%s', async (_field, put) => {
    for (const lone of LONES) {
      for (const endpoint of ['mcp', 'approver'] as const) {
        const aud = endpoint === 'mcp' ? AUDIENCE_MCP : AUDIENCE_APPROVER;
        expect(await mapVerifiedToken(toVerifiedToken(issuer, put(lone, DEFAULT_ISSUER), { aud }), endpoint, IDENTITY)).toBeNull();
      }
    }
  });

  it('a valid pair (an emoji) in every one of them maps, and the principal carries it and encodes', async () => {
    // Not the issuer: a trusted issuer is a printable-ASCII URL, matched exactly.
    for (const [field, put] of TOKEN_FIELDS.filter(([field]) => field !== 'the issuer')) {
      const principal = await mapVerifiedToken(toVerifiedToken(issuer, put(EMOJI, DEFAULT_ISSUER)), 'mcp', IDENTITY);
      expect(principal, field).not.toBeNull();
      expect(canonicalise(principal, { undefinedMembers: 'omit' }), field).toContain(EMOJI);
    }
    const all = await mapVerifiedToken(
      toVerifiedToken(issuer, { sub: `user${EMOJI}`, tid: `t${EMOJI}`, act: { sub: `a${EMOJI}`, iss: `i${EMOJI}` }, scope: `mcp r${EMOJI}`, client_id: `app${EMOJI}`, oid: `p${EMOJI}`, dept: `f${EMOJI}` }),
      'mcp',
      IDENTITY,
    );
    expect(all).toMatchObject({
      subject: `user${EMOJI}`,
      tenant: `corp/t${EMOJI}`,
      delegation: [{ subject: `a${EMOJI}`, issuer: `i${EMOJI}` }],
      scopes: ['mcp', `r${EMOJI}`],
      clientId: `app${EMOJI}`,
      quotaKey: JSON.stringify([DEFAULT_ISSUER, `corp/t${EMOJI}`, `user${EMOJI}`, `app${EMOJI}`]),
      userKey: JSON.stringify([DEFAULT_ISSUER, `p${EMOJI}`]),
      claims: { dept: `f${EMOJI}` },
    });
    expect(holdsLone(all)).toBe(false);
  });

  it('a PersonResolver answer with one refuses the token, with one fixed warning that carries no value', async () => {
    const warn = quietWarn();
    for (const lone of LONES) {
      const identity = identityFor(DEFAULT_ISSUER, { resolver: () => `person${lone}`, version: 'v1' });
      expect(await mapVerifiedToken(toVerifiedToken(issuer), 'mcp', identity)).toBeNull();
    }
    expect(warn.mock.calls).toEqual(
      LONES.map(() => [
        'MCPack: the PersonResolver (version "v1") of a trusted issuer in namespace "corp" gave a person key with a lone ' +
          '(unpaired) UTF-16 surrogate, so the token was refused.',
      ]),
    );
    // With a valid pair, the answer is the person key.
    const identity = identityFor(DEFAULT_ISSUER, { resolver: () => `person${EMOJI}`, version: 'v1' });
    expect(await mapVerifiedToken(toVerifiedToken(issuer), 'mcp', identity)).toMatchObject({ userKey: JSON.stringify([DEFAULT_ISSUER, `person${EMOJI}`]) });
    expect(warn).toHaveBeenCalledTimes(LONES.length);
  });

  it('a token refused for one never reaches the PersonResolver', async () => {
    const resolver = vi.fn(() => 'person-1');
    const identity = identityFor(DEFAULT_ISSUER, { resolver, version: 'v1' });
    // The person value isn't read from a claim here, so that row has nothing to refuse.
    for (const [field, put] of TOKEN_FIELDS.filter(([field]) => field !== 'the person value')) {
      expect(await mapVerifiedToken(toVerifiedToken(issuer, put('\ud800', DEFAULT_ISSUER)), 'mcp', identity), field).toBeNull();
    }
    expect(resolver).not.toHaveBeenCalled();
  });
});

// ─── A custom identity.resolver ────────────────────────────────────────────────

const CUSTOM: Principal = {
  kind: 'verified',
  issuer: 'https://custom.test.invalid',
  subject: 'alice',
  clientId: 'app',
  tenant: 'corp/acme',
  delegation: [{ subject: 'agent', issuer: 'https://agent.test.invalid' }],
  scopes: ['mcp', 'read'],
  quotaKey: '["bk"]',
  userKey: '["uk"]',
  claims: { dept: 'finance' },
};

/** A copy of {@link CUSTOM} with `v` in one of its strings. */
const PRINCIPAL_FIELDS: ReadonlyArray<readonly [string, (v: string) => Principal]> = [
  ['issuer', (v) => ({ ...CUSTOM, issuer: `https://custom.test.invalid/${v}` })],
  ['subject', (v) => ({ ...CUSTOM, subject: `alice${v}` })],
  ['clientId', (v) => ({ ...CUSTOM, clientId: `app${v}` })],
  ['tenant', (v) => ({ ...CUSTOM, tenant: `corp/${v}` })],
  ['quotaKey', (v) => ({ ...CUSTOM, quotaKey: `bk${v}` })],
  ['userKey', (v) => ({ ...CUSTOM, userKey: `uk${v}` })],
  ['a delegation hop subject', (v) => ({ ...CUSTOM, delegation: [{ subject: `agent${v}` }] })],
  ['a delegation hop issuer', (v) => ({ ...CUSTOM, delegation: [{ subject: 'agent', issuer: `https://agent.test.invalid/${v}` }] })],
  ['a later hop', (v) => ({ ...CUSTOM, delegation: [...CUSTOM.delegation, { subject: `agent${v}` }] })],
  ['a hop given as a bare string', (v) => ({ ...CUSTOM, delegation: [`agent${v}`] as unknown as Principal['delegation'] })],
  ['a scope', (v) => ({ ...CUSTOM, scopes: ['mcp', `read${v}`] })],
  ['a claim name', (v) => ({ ...CUSTOM, claims: { [`dept${v}`]: 'finance' } })],
  ['a claim value', (v) => ({ ...CUSTOM, claims: { dept: `finance${v}` } })],
];

const OPAQUE: VerifiedToken = { token: 'opaque', clientId: '', scopes: [] };

/** An identity runtime whose custom resolver hands on `principal`, behind a verifier that accepts any token. */
function customRuntime(principal: Principal) {
  const verifier = {
    verifyAccessToken: async (token: string) => ({ token, clientId: '', scopes: [], expiresAt: Math.floor(Date.now() / 1000) + 300, resource: new URL(AUDIENCE_MCP) }),
  };
  const identity = snapshotIdentityConfig({ resolver: () => principal, verifier, resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER } }, ENFORCE);
  return createIdentityRuntime(identity, ENFORCE);
}

describe('a custom identity.resolver: a principal with a lone surrogate in any string is refused', () => {
  it('the baseline principal is handed on', async () => {
    const ok = Object.freeze({ ...CUSTOM });
    // Handed on as a checked copy (draft §7), equal to what the resolver gave.
    expect(await customRuntime(ok).resolve({ transport: 'http', endpoint: 'mcp', token: OPAQUE })).toEqual(ok);
  });

  it.each(PRINCIPAL_FIELDS)('%s', async (field, put) => {
    for (const lone of LONES) {
      const runtime = customRuntime(Object.freeze(put(lone)));
      expect(await runtime.resolve({ transport: 'http', endpoint: 'mcp', token: OPAQUE })).toBeNull();
      expect(await runtime.resolve({ transport: 'stdio', endpoint: 'mcp' })).toBeNull();
      // Over HTTP: the one fixed refusal, whatever failed.
      const refusal = await runtime.authenticate('mcp', 'Bearer opaque').then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refusal).toBeInstanceOf(OAuthError);
      expect(refusal).toMatchObject({ code: 'invalid_token', message: 'The access token is invalid.' });
    }
    const ok = Object.freeze(put(EMOJI));
    if (field === 'a hop given as a bare string') {
      // Draft §7: a hop is an object { subject, issuer? }; a bare string is refused whatever it holds.
      expect(await customRuntime(ok).resolve({ transport: 'http', endpoint: 'mcp', token: OPAQUE })).toBeNull();
      return;
    }
    // With a valid pair in the same place, the principal is handed on unchanged (as a checked copy, draft §7).
    expect(await customRuntime(ok).authenticate('mcp', 'Bearer opaque')).toEqual(ok);
  });
});

// ─── HTTP, end to end ──────────────────────────────────────────────────────────

/** Echoes its text. */
const TOOLS: BuildToolDefinition[] = [
  { name: 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, handler: (args) => String((args as { text?: unknown }).text) },
];

const KEYS = () => ({
  request: { active: { id: 'req-1', key: randomBytes(32) } },
  requestState: { active: { id: 'rs-1', key: randomBytes(32) } },
  content: { active: { id: 'ct-1', key: randomBytes(32) } },
  webhook: { active: { id: 'wh-1', key: randomBytes(32) } },
  principal: { active: { id: 'pr-1', key: randomBytes(32) } },
});

/** A build-mode server over HTTP, trusting one OIDC issuer (tenants by `tid`, people by `oid`, `dept` allowlisted). */
async function served(roleMapping: MCPackConfig['roleMapping'] = [{ when: {}, role: 'finance' }]) {
  const issuers = await startIssuerServer();
  cleanups.push(() => issuers.close());
  const issuer = issuers.addIssuer('e');
  const verifier = await createOidcVerifier({ issuers: [{ issuer: issuer.issuer, audiences: [AUDIENCE_MCP, AUDIENCE_APPROVER] }], allowInsecureLocalhost: true });
  const store = createTestMemoryStateStore();
  const config: MCPackConfig = {
    roles: { finance: { tools: ['echo'] } },
    keys: KEYS(),
    identity: {
      issuers: [{ issuer: issuer.issuer, namespace: 'corp', tenant: { claim: 'tid' }, person: { claim: 'oid' }, claims: ['dept'] }],
      resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER },
      verifier,
    },
    roleMapping,
  };
  const assembled = await startAssembled(assemble(config, { ...createBuildBackend(TOOLS), serverInfo: { name: 'identity-surrogates', version: '1.0.0' }, store }));
  const surface = servingSurface(assembled);
  cleanups.push(() => surface.handle.destroy());
  const listener = await surface.createHttpListener({ allowedHosts: ['127.0.0.1'] });
  await new Promise<void>((resolve) => listener.server.listen(0, '127.0.0.1', () => resolve()));
  cleanups.push(() => listener.close());
  return {
    iss: issuer.issuer,
    url: `http://127.0.0.1:${(listener.server.address() as AddressInfo).port}/mcp`,
    mint: (claims: Record<string, unknown>) => issuer.mint(claims),
    async records(): Promise<CallerEvidenceRecord[]> {
      const out: CallerEvidenceRecord[] = [];
      for await (const [, entry] of store.scan('evidence/')) out.push(entry.value as CallerEvidenceRecord);
      return out;
    },
  };
}

const CALL = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo","arguments":{"text":"hi"}}}';

/** The answer to a tools/call with `token`: status, challenge and body. */
async function answer(url: string, token: string): Promise<{ status: number; challenge: string | null; body: string }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: CALL,
  });
  return { status: res.status, challenge: res.headers.get('www-authenticate'), body: await res.text() };
}

/** Call `echo` through an SDK client carrying `token`. */
async function callEcho(url: string, token: string): Promise<CallToolResult> {
  const client = new Client({ name: 'identity-surrogates', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  cleanups.push(() => client.close());
  return (await client.callTool({ name: 'echo', arguments: { text: 'hi' } })) as CallToolResult;
}

/** Every record encodes as canonical JSON and holds no lone surrogate. */
function expectWritable(records: CallerEvidenceRecord[]): void {
  for (const record of records) {
    expect(() => canonicalise(record, { undefinedMembers: 'omit' })).not.toThrow();
    expect(holdsLone(record)).toBe(false);
  }
}

describe('HTTP: a token with a lone surrogate in an identity string gets the 401 of any invalid token, and no record', () => {
  it('subject, issuer, tenant, delegation hops, a scope, the client ID, the person value and an allowlisted claim', async () => {
    const d = await served();
    // The 401 for a token that is not a token at all: every refusal below must be exactly this.
    const reference = await answer(d.url, 'not-a-token');
    expect(reference.status).toBe(401);
    expect(reference.challenge).toMatch(/^Bearer /);
    expect(reference.challenge).toContain('error="invalid_token"');
    expect(reference.challenge).toContain('error_description="The access token is invalid."');
    for (const [field, put] of TOKEN_FIELDS) {
      for (const lone of LONES) {
        expect(await answer(d.url, d.mint(put(lone, d.iss))), field).toEqual(reference);
      }
    }
    // Nothing reached the gate, so nothing was recorded.
    expect(await d.records()).toEqual([]);

    // The same deployment serves the kit's default token, and a valid pair in every field.
    expect((await callEcho(d.url, d.mint({}))).content).toEqual([{ type: 'text', text: 'hi' }]);
    const emoji = d.mint({ sub: `user${EMOJI}`, tid: `t${EMOJI}`, act: { sub: `a${EMOJI}` }, scope: `mcp r${EMOJI}`, client_id: `app${EMOJI}`, oid: `p${EMOJI}`, dept: `f${EMOJI}` });
    const result = await callEcho(d.url, emoji);
    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'hi' }]);
    const records = await d.records();
    expect(records.filter((e) => e.phase === 'authorized')).toHaveLength(2);
    expect(records.filter((e) => e.phase === 'authorized').every((e) => e.role === 'finance')).toBe(true);
    expectWritable(records);
  });
});

// ─── Role mapping at runtime ───────────────────────────────────────────────────

const SURROGATE_ROLE_WARNING =
  'MCPack: the roleMapping function returned a role name with a lone (unpaired) UTF-16 surrogate, so the caller gets no role (no tools). Shown once.';

describe('role mapping: a role with a lone surrogate, chosen at runtime, is no role', () => {
  it('end to end: a mapping function that halves an emoji claim gives no role, default deny, never a throw', async () => {
    const warn = quietWarn();
    // A careless slice by UTF-16 unit cuts the pair and leaves a lone high surrogate.
    const d = await served((principal) => String(principal.claims?.dept).slice(0, 1));
    const token = d.mint({ dept: EMOJI });
    for (let n = 0; n < 2; n++) {
      const result = await callEcho(d.url, token);
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: 'text', text: 'Unknown tool: echo' }]);
    }
    expect(warn.mock.calls).toEqual([[SURROGATE_ROLE_WARNING]]);
    const records = await d.records();
    expect(records.filter((e) => e.phase === 'authorized')).toEqual([]);
    expect(records.filter((e) => e.phase === 'denied')).toHaveLength(2);
    expect(records.every((e) => e.role === null)).toBe(true);
    expectWritable(records);
  });

  it('a configured role name with one, returned by a mapping function, is no role, with one warning; other answers still map', () => {
    const warn = quietWarn();
    const lone = 'finance\udc00';
    const fn: RoleMapping = (principal) => (principal.subject === 'alice' ? lone : 'finance');
    const mapping = createRoleMapping(fn, { roles: { [lone]: { tools: ['echo'] }, finance: { tools: ['echo'] } }, allowlistedClaims: new Set() });
    const alice = Object.freeze({ ...CUSTOM });
    expect(mapping(alice)).toBeUndefined();
    expect(mapping(alice)).toBeUndefined();
    expect(mapping(Object.freeze({ ...CUSTOM, subject: 'bob' }))).toBe('finance');
    expect(warn.mock.calls).toEqual([[SURROGATE_ROLE_WARNING]]);
  });
});

// ─── Startup ───────────────────────────────────────────────────────────────────

const CALLER: StaticPrincipalConfig = { issuer: 'static', subject: 'stdio', tenant: 'local', userKey: '["static","stdio"]', role: 'agent', clientId: 'cli' };

const startupInput = () => ({ ...createBuildBackend(TOOLS), serverInfo: { name: 'identity-surrogates', version: '1.0.0' }, store: createTestMemoryStateStore() });

/** The startup refusal of a field with a lone surrogate. */
const refusal = (field: string, advice = ''): string =>
  `MCPack: ${field} has a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses.${advice}`;

/** The message `assemble` throws for `config`. */
function startupError(config: MCPackConfig): string {
  try {
    assemble(config, startupInput()).handle.destroy();
  } catch (error: unknown) {
    return (error as Error).message;
  }
  throw new Error('assemble started');
}

/** A static principal config with `v` in one field, the field's name in the message, and its advice. */
const STATIC_FIELDS: ReadonlyArray<readonly [string, (v: string) => StaticPrincipalConfig, string]> = [
  ['issuer', (v) => ({ ...CALLER, issuer: `static${v}` }), ''],
  ['subject', (v) => ({ ...CALLER, subject: `stdio${v}` }), ''],
  ['tenant', (v) => ({ ...CALLER, tenant: `local/${v}` }), ''],
  ['userKey', (v) => ({ ...CALLER, userKey: `uk${v}` }), ''],
  ['clientId', (v) => ({ ...CALLER, clientId: `cli${v}` }), ''],
  ['role', (v) => ({ ...CALLER, role: `agent${v}` }), ' Rename the role.'],
];

describe('startup: a configured identity string or role name with a lone surrogate is refused, by name', () => {
  const roles = { agent: { tools: ['echo'] } };

  it.each(STATIC_FIELDS)("identity.static: the static principal's %s", (field, put, advice) => {
    for (const lone of LONES) {
      expect(startupError({ roles, identity: { static: put(lone) } })).toBe(refusal(`the static principal's ${field}`, advice));
    }
  });

  it('the tenant namespace as well as its label', () => {
    expect(startupError({ roles, identity: { static: { ...CALLER, tenant: 'lo\ud800cal' } } })).toBe(refusal("the static principal's tenant"));
  });

  it('config.defaultRole', () => {
    for (const lone of LONES) {
      expect(startupError({ roles, defaultRole: `agent${lone}` })).toBe(refusal('config.defaultRole', ' Rename the role.'));
    }
  });

  it('config.developerApprover.principal', () => {
    for (const lone of LONES) {
      const developerApprover = { principal: { ...CALLER, subject: `dev${lone}` }, tokenFile: 'developer-token' };
      expect(startupError({ roles, identity: { static: CALLER }, developerApprover })).toBe(
        `MCPack: config.developerApprover.principal: ${refusal("the static principal's subject").replace(/^MCPack: /, '')}`,
      );
    }
  });

  it("a role-mapping rule's role; when config.roles defines it, the role name there first (D-20-16)", () => {
    for (const lone of LONES) {
      const name = `finance${lone}`;
      const where = 'config.roleMapping[1].role';
      const rules = [{ when: { subject: 'x' }, role: 'agent' }, { when: {}, role: name }];
      // config.roles is read before the role mapping, and refuses the name by its place.
      expect(startupError({ roles: { ...roles, [name]: { tools: ['echo'] } }, roleMapping: rules })).toBe(
        refusal('a role name in config.roles', ' Rename the role.'),
      );
      expect(startupError({ roles, roleMapping: rules })).toBe(refusal(where, ' Rename the role.'));
    }
  });

  it('with a valid pair (an emoji) in every field and role name, it starts and serves stdio, and the records encode', async () => {
    const role = `agent${EMOJI}`;
    const caller: StaticPrincipalConfig = { issuer: `static${EMOJI}`, subject: `stdio${EMOJI}`, tenant: `local/${EMOJI}`, userKey: `uk${EMOJI}`, role, clientId: `cli${EMOJI}` };
    const store = createTestMemoryStateStore();
    const config: MCPackConfig = { roles: { [role]: { tools: ['echo'] }, finance: { tools: ['echo'] } }, keys: KEYS(), identity: { static: caller }, roleMapping: [{ when: {}, role: 'finance' }] };
    const surface = servingSurface(await startAssembled(assemble(config, { ...startupInput(), store })));
    cleanups.push(() => surface.handle.destroy());
    const pair = createStdioPair();
    const conn = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
    cleanups.push(() => conn.close());
    const client = new Client({ name: 'identity-surrogates', version: '1' });
    await client.connect(pair.client);
    cleanups.push(() => client.close());
    const result = (await client.callTool({ name: 'echo', arguments: { text: 'hi' } })) as CallToolResult;
    expect(result.content).toEqual([{ type: 'text', text: 'hi' }]);
    const records: CallerEvidenceRecord[] = [];
    for await (const [, entry] of store.scan('evidence/')) records.push(entry.value as CallerEvidenceRecord);
    expect(records.filter((e) => e.phase === 'authorized').map((e) => e.role)).toEqual([role]);
    expectWritable(records);
    expect(canonicalise(records[0], { undefinedMembers: 'omit' })).toContain(EMOJI);
    // A rule may map to a role named with a valid pair, too.
    assemble({ roles: { [role]: { tools: ['echo'] } }, roleMapping: [{ when: {}, role }] }, startupInput()).handle.destroy();
  });
});
