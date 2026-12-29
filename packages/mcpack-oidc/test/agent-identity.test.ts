/**
 * Runs the configurations in docs/agent-identity.md exactly as printed, and checks what they do.
 *
 * The page's `<!-- runnable: NAME -->` blocks are read from the file and evaluated. The page's prose is not read: it is
 * checked by hand, and a changed sentence does not fail this test. The only thing added to the blocks is `fetch`: the printed issuer URLs are answered by the identity kit's issuers, with no
 * network. Agents call over MCPack's HTTP edge through the real verifier. The principals that come out are then put
 * through MCPack's real plan store, quotas, holds, check-back and rule AR over a memory store.
 */
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TestIssuer } from '../../../test/support/identity-kit.js';
import type { MintOptions } from '../../../test/support/identity-kit.js';
import { quotaFixture, testRing, textOf } from '../../../test/support/counting-upstream.js';
import { identityOverlap } from '../../../src/approvals/rule-ar.js';
import type { Principal } from '../../../src/contracts.js';
import { createHoldAdmission } from '../../../src/holds/admit.js';
import { createCheckBack } from '../../../src/holds/check-back.js';
import { callerKeysOf, createHoldStore } from '../../../src/holds/hold-store.js';
import { snapshotIdentityConfig } from '../../../src/identity/config.js';
import type { IdentityConfig } from '../../../src/identity/config.js';
import { mapVerifiedToken } from '../../../src/identity/principal.js';
import { createRoleMapping } from '../../../src/identity/role-mapping.js';
import type { RoleMappingRule } from '../../../src/identity/role-mapping.js';
import { createMCPackServer } from '../../../src/index.js';
import { GENERIC_REFUSAL_TEXT } from '../../../src/pipeline/refusals.js';
import { policyHash } from '../../../src/rulebook/validate.js';
import type { Rulebook } from '../../../src/rulebook/types.js';
import { snapshotRoleConfig } from '../../../src/roles.js';
import type { RoleConfig } from '../../../src/types.js';
import { createOidcVerifier } from '../src/index.js';
import type { OidcVerifierOptions } from '../src/index.js';

// ─── The page ───

const PAGE = readFileSync(new URL('../../../docs/agent-identity.md', import.meta.url), 'utf8');
const BLOCKS = new Map(
  [...PAGE.matchAll(/<!-- runnable: ([a-z-]+) -->\n```js\n([\s\S]*?)\n```/g)].map((m) => [m[1]!, m[2]!]),
);

const AS = 'https://as.example.com';
const AGENTS = 'https://agents.example.com';
const LOGIN = 'https://login.example.com';
const MCP = 'https://tools.example.com/mcp';
const APPROVER = 'https://tools.example.com/approver';

interface Printed {
  identity: IdentityConfig;
  roles: RoleConfig;
  roleMapping: RoleMappingRule[];
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

/** A `fetch` that answers discovery and key requests for these issuers. */
function servedBy(issuers: Map<string, TestIssuer>): typeof fetch {
  return async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    for (const [base, kit] of issuers) {
      if (url === `${base}/.well-known/openid-configuration`) {
        return Response.json({ issuer: base, jwks_uri: `${base}/.well-known/jwks.json`, subject_types_supported: ['public'] });
      }
      if (url === `${base}/.well-known/jwks.json`) return Response.json(kit.jwks());
    }
    return new Response('not found', { status: 404 });
  };
}

/** One issuer per printed URL, served to the printed verifier through `fetch`. */
async function load(name: string): Promise<Printed & { issuers: Map<string, TestIssuer> }> {
  const issuers = new Map<string, TestIssuer>([
    [AS, new TestIssuer({ issuer: AS })],
    [AGENTS, new TestIssuer({ issuer: AGENTS, alg: 'RS256' })],
    [LOGIN, new TestIssuer({ issuer: LOGIN })],
  ]);
  const served = servedBy(issuers);
  const withFetch = (options: OidcVerifierOptions) => createOidcVerifier({ ...options, fetch: served });
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
    ...args: string[]
  ) => (...values: unknown[]) => Promise<Printed>;
  const run = new AsyncFunction('createOidcVerifier', `${BLOCKS.get(name)!}\nreturn { identity, roles, roleMapping };`);
  return { ...(await run(withFetch)), issuers };
}

interface Seen {
  principal: Principal;
  role: string;
}

/** A server over the printed configuration: `call(token)` gives the principal and role a tool sees, or the status. */
async function serve(printed: Printed): Promise<(token: string) => Promise<Seen | number>> {
  const server = await createMCPackServer({
    name: 'agent-identity',
    version: '1.0.0',
    roles: printed.roles,
    roleMapping: printed.roleMapping,
    identity: printed.identity,
    tools: [
      {
        name: 'whoami',
        description: 'whoami',
        inputSchema: { type: 'object', properties: {} },
        handler: (_args: unknown, context: { principal: Principal; role: string | undefined }) =>
          JSON.stringify({ principal: context.principal, role: context.role }),
      },
    ],
  });
  const listener = await server.createHttpListener({ allowedHosts: ['127.0.0.1'] });
  await new Promise<void>((resolve) => listener.server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    await listener.close();
    await server.handle.destroy();
  });
  const url = `http://127.0.0.1:${(listener.server.address() as AddressInfo).port}/mcp`;
  return async (token) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } }),
    });
    const body = await response.text();
    if (response.status !== 200) return response.status;
    const data = /^data: (.*)$/m.exec(body)?.[1] ?? body;
    return JSON.parse((JSON.parse(data) as { result: { content: { text: string }[] } }).result.content[0]!.text) as Seen;
  };
}

async function seen(call: (token: string) => Promise<Seen | number>, token: string): Promise<Seen> {
  const answer = await call(token);
  if (typeof answer === 'number') throw new Error(`refused with HTTP ${answer}`);
  return answer;
}

/** An access token as an authorization server might issue one to an agent: no person claim. */
function agentToken(printed: { issuers: Map<string, TestIssuer> }, id: string, claims: Record<string, unknown> = {}): string {
  return printed.issuers.get(AS)!.mint(
    { sub: `agent:${id}`, agent_id: id, client_id: `client-${id}`, aud: MCP, ...claims },
    { omit: ['oid', 'tid'] },
  );
}

/** A self-hosted agent identity token: `typ` agent+jwt, no client ID, no scope. */
function selfHosted(printed: { issuers: Map<string, TestIssuer> }, id: string, actor?: string, header?: MintOptions['header']): string {
  return printed.issuers.get(AGENTS)!.mint(
    { sub: `agent:${id}`, agent_id: id, token_use: 'agent', aud: MCP, ...(actor === undefined ? {} : { actor_sub: actor }) },
    { omit: ['oid', 'tid', 'client_id', 'scope'], header: header ?? { typ: 'agent+jwt' } },
  );
}

/** A person's approver token from the login issuer. */
function humanToken(printed: { issuers: Map<string, TestIssuer> }, oid: string, claims: Record<string, unknown> = {}): string {
  return printed.issuers
    .get(LOGIN)!
    .mint({ sub: `human:${oid}`, oid, client_id: 'approval-app', scope: 'approve', aud: APPROVER, ...claims });
}

/** What the approver endpoint makes of a token: the principal and role, or null when it is refused. */
async function atApprover(printed: Printed, token: string): Promise<Seen | null> {
  const info = await printed.identity.verifier!.verifyAccessToken(token).catch(() => null);
  if (info === null) return null;
  const snapshot = snapshotIdentityConfig(printed.identity);
  const principal = await mapVerifiedToken(info as never, 'approver', snapshot);
  if (principal === null) return null;
  const mapping = createRoleMapping(printed.roleMapping, {
    roles: printed.roles,
    allowlistedClaims: new Set([...snapshot.issuers.values()].flatMap((issuer) => issuer.claims)),
  });
  return { principal, role: mapping(principal)! };
}

const ring = testRing();
/** Rule AR's self-approval verdict for this approver and this caller. */
const overlap = (approver: Principal, caller: Principal): string => identityOverlap(callerKeysOf(ring, approver), callerKeysOf(ring, caller));

// ─── What the principals mean: the real plan store, quotas, holds and check-back ───

const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    note: { needsPlan: false },
    push: { needsPlan: true, effect: 'push', hold: { when: [{ id: 'push.force', arg: '/force', op: 'eq', value: true }], approverRole: 'lead' } },
  },
  rollingCaps: [{ id: 'one-note', tools: ['note'], windowSeconds: 3_600, calls: 1 }],
  planApproverRole: 'lead',
  planCaps: { '*': { tools: { push: { calls: 10 } }, maxExpiresInSeconds: 3_600 } },
};

function world() {
  let admit: ReturnType<typeof createHoldAdmission>;
  let checkBack: ReturnType<typeof createCheckBack>;
  const f = quotaFixture({
    schemas: {
      note: { type: 'object', properties: {} },
      push: { type: 'object', properties: { force: { type: 'boolean' } }, required: ['force'] },
    },
    rulebook: RULEBOOK,
    hooks: { admitHold: (call, decision) => admit(call, decision), checkBack: (input) => checkBack(input) },
  });
  const content = testRing();
  const request = testRing();
  const holds = createHoldStore({ store: f.store, contentKey: () => content, requestKey: () => request, now: () => f.now() });
  admit = createHoldAdmission(holds, { rulebook: f.rulebook, policyHash: policyHash(f.rulebook) });
  checkBack = createCheckBack(holds);
  return {
    /** Whether this call of the capped tool ran. */
    note: async (p: Principal) => (await f.call(p, 'note', {})).outcome,
    async plan(p: Principal): Promise<string> {
      return (await f.declare(p, { goal: 'g', tools: ['push'] })).plan_handle as string;
    },
    push: (p: Principal, plan: string, extra: Record<string, unknown> = {}) => f.call(p, 'push', { force: true, plan_handle: plan, ...extra }),
  };
}

const holdIdOf = (outcome: Awaited<ReturnType<ReturnType<typeof world>['push']>>): string =>
  (JSON.parse(textOf(outcome.result)) as { hold_id: string }).hold_id;

/** What the page says about plans, holds and check-backs, for two different agents. */
async function expectPrivatePlansAndHolds(a: Principal, b: Principal): Promise<void> {
  const w = world();
  const planA = await w.plan(a);
  // B can't use A's plan.
  expect((await w.push(b, planA)).outcome).toBe('deny');
  const held = await w.push(a, planA);
  expect(held.outcome).toBe('hold');
  const holdId = holdIdOf(held);
  // The same call from B, under its own plan, is another hold.
  const planB = await w.plan(b);
  expect(holdIdOf(await w.push(b, planB))).not.toBe(holdId);
  // A checks back and hears about its hold; B hears the generic refusal.
  expect(textOf((await w.push(a, planA, { hold_id: holdId })).result)).toContain(holdId);
  const other = textOf((await w.push(b, planB, { hold_id: holdId })).result);
  expect(other).not.toContain(holdId);
  expect(other).toContain(GENERIC_REFUSAL_TEXT);
}

// ─── Tests ───

describe('docs/agent-identity.md', () => {
  it('has exactly the three runnable configurations', () => {
    expect([...BLOCKS.keys()]).toEqual(['own-person', 'owner', 'self-hosted']);
    expect(PAGE.match(/```js/g)).toHaveLength(3);
  });

  it('1: each agent is its own person, with its own caps, plans and holds', async () => {
    const printed = await load('own-person');
    const call = await serve(printed);
    const a = await seen(call, agentToken(printed, 'agent_A'));
    const b = await seen(call, agentToken(printed, 'agent_B'));
    expect([a.role, b.role]).toEqual(['support', 'billing']);
    expect(a.principal.userKey).toBe(JSON.stringify([AS, 'agent_A']));
    expect(a.principal.quotaKey).toBe(JSON.stringify([AS, 'corp', 'agent:agent_A', 'client-agent_A']));
    expect(await call(printed.issuers.get(AS)!.mint({ sub: 'x', aud: MCP }, { omit: ['oid'] }))).toBe(401);

    const w = world();
    expect(await w.note(a.principal)).toBe('allow');
    expect(await w.note(a.principal)).toBe('deny');
    expect(await w.note(b.principal)).toBe('allow');
    await expectPrivatePlansAndHolds(a.principal, b.principal);

    expect(overlap(b.principal, a.principal)).toBe('none');
    // A shared client ID makes them "self" all the same.
    const sharedA = await seen(call, agentToken(printed, 'agent_A', { client_id: 'shared' }));
    const sharedB = await seen(call, agentToken(printed, 'agent_B', { client_id: 'shared' }));
    expect(overlap(sharedB.principal, sharedA.principal)).toBe('self');
  });

  it('1: agents that share sub and client ID share a quotaKey, and so plans and check-backs', async () => {
    const printed = await load('own-person');
    const call = await serve(printed);
    const shared = { sub: 'service-account', client_id: 'shared' };
    const a = await seen(call, agentToken(printed, 'agent_A', shared));
    const b = await seen(call, agentToken(printed, 'agent_B', shared));
    expect(a.principal.userKey).not.toBe(b.principal.userKey);
    expect(a.principal.quotaKey).toBe(b.principal.quotaKey);
    const w = world();
    const plan = await w.plan(a.principal);
    const held = holdIdOf(await w.push(a.principal, plan));
    expect(textOf((await w.push(b.principal, plan, { hold_id: held })).result)).toContain(held);
  });

  it('2: the resolver gives the owner: caps are shared, plans and holds are not', async () => {
    const printed = await load('owner');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const call = await serve(printed);
    const [a, b, c] = await Promise.all(['agent_A', 'agent_B', 'agent_C'].map((id) => seen(call, agentToken(printed, id))));
    expect(a!.principal.userKey).toBe(JSON.stringify([AS, 'team-finance']));
    expect(b!.principal.userKey).toBe(a!.principal.userKey);
    expect(c!.principal.userKey).toBe(JSON.stringify([AS, 'team-ops']));
    expect(b!.principal.quotaKey).not.toBe(a!.principal.quotaKey);
    expect(await call(agentToken(printed, 'agent_Z'))).toBe(401);
    expect(warn.mock.calls.flat().join('\n')).toContain('PersonResolver (version "owners-1")');

    const w = world();
    expect(await w.note(a!.principal)).toBe('allow');
    expect(await w.note(b!.principal)).toBe('deny');
    expect(await w.note(c!.principal)).toBe('allow');
    await expectPrivatePlansAndHolds(a!.principal, b!.principal);

    expect(overlap(b!.principal, a!.principal)).toBe('self');
    expect(overlap(c!.principal, a!.principal)).toBe('none');
  });

  it('2 and 3: MCPack does not connect a person at the login issuer with the same value at the agent issuer', async () => {
    const owner = await load('self-hosted');
    const call = await serve(owner);
    const a = await seen(call, selfHosted(owner, 'agent_A', 'alice'));
    const alice = await atApprover(owner, humanToken(owner, 'alice'));
    expect(alice!.role).toBe('approver');
    expect(alice!.principal.userKey).toBe(JSON.stringify([LOGIN, 'alice']));
    expect(a.principal.userKey).toBe(JSON.stringify([AGENTS, 'alice']));
    expect(overlap(alice!.principal, a.principal)).toBe('none');
    // The approver's client ID matching the caller's is refused.
    const printed = await load('owner');
    const agent = await seen(await serve(printed), agentToken(printed, 'agent_A'));
    const sameClient = await atApprover(printed, humanToken(printed, 'bob', { client_id: 'client-agent_A' }));
    expect(overlap(sameClient!.principal, agent.principal)).toBe('self');
  });

  it.each(['own-person', 'owner'])('%s: an agent token is refused at the approver endpoint; a person gets the approver role', async (name) => {
    const printed = await load(name);
    expect(await atApprover(printed, agentToken(printed, 'agent_A'))).toBeNull();
    expect(await atApprover(printed, agentToken(printed, 'agent_A', { aud: APPROVER, scope: 'approve' }))).toBeNull();
    const human = await atApprover(printed, humanToken(printed, 'bob'));
    expect(human!.role).toBe('approver');
    expect(human!.principal.tenant).toBe('corp');
  });

  it('one issuer for agents and people: the printed approver rule lets an agent approve, one that names a people claim does not', async () => {
    const printed = await load('own-person');
    const fetch = servedBy(printed.issuers);
    const entry = { issuer: AS, audiences: [MCP, APPROVER] };
    await expect(createOidcVerifier({ issuers: [entry, entry], fetch })).rejects.toThrow('listed once');
    const verifier = await createOidcVerifier({ issuers: [entry], fetch });
    const printedRules = printed.roleMapping.map((rule) =>
      rule.role === 'approver' ? { ...rule, when: { ...rule.when, issuer: AS } } : rule,
    );
    const peopleRules = printedRules.map((rule) =>
      rule.role === 'approver' ? { ...rule, when: { ...rule.when, claims: { user_type: 'person' } } } : rule,
    );
    const merged = (roleMapping: RoleMappingRule[], person: NonNullable<IdentityConfig['issuers']>[number]['person']): Printed => ({
      roles: printed.roles,
      roleMapping,
      identity: {
        ...printed.identity,
        issuers: [{ issuer: AS, namespace: 'corp', tenant: 'single', person, claims: ['agent_id', 'user_type'] }],
        verifier,
      },
    });
    const both = {
      resolver: (token: { extra?: Record<string, unknown> }) => {
        const claims = token.extra?.claims as { agent_id?: string; oid?: string } | undefined;
        return claims?.agent_id ?? claims?.oid;
      },
      version: 'both-1',
    } as NonNullable<IdentityConfig['issuers']>[number]['person'];
    const atBoth = { aud: APPROVER, scope: 'approve' };
    const person = printed.issuers.get(AS)!.mint({ sub: 'human:bob', oid: 'bob', user_type: 'person', client_id: 'approval-app', ...atBoth });

    const loose = merged(printedRules, both);
    const agentA = await seen(await serve(loose), agentToken(printed, 'agent_A'));
    // No earlier rule names agent_C; one names agent_B.
    const agentC = await atApprover(loose, agentToken(printed, 'agent_C', atBoth));
    expect(agentC!.role).toBe('approver');
    expect(overlap(agentC!.principal, agentA.principal)).toBe('none');
    expect((await atApprover(loose, agentToken(printed, 'agent_B', atBoth)))!.role).toBe('billing');

    const strict = merged(peopleRules, both);
    expect((await atApprover(strict, agentToken(printed, 'agent_C', atBoth)))!.role).toBeUndefined();
    expect((await atApprover(strict, person))!.role).toBe('approver');
    // With the agents' person claim instead of a resolver, the person is refused.
    expect(await atApprover(merged(peopleRules, { claim: 'agent_id' }), person)).toBeNull();
  });

  it('3: actor_sub is the person; without it, or without the typ line, the token is refused', async () => {
    const printed = await load('self-hosted');
    const call = await serve(printed);
    const a = await seen(call, selfHosted(printed, 'agent_A', 'alice'));
    const b = await seen(call, selfHosted(printed, 'agent_B', 'alice'));
    expect([a.role, b.role]).toEqual(['support', 'billing']);
    expect(a.principal.userKey).toBe(JSON.stringify([AGENTS, 'alice']));
    expect(a.principal.quotaKey).toBe(JSON.stringify([AGENTS, 'corp', 'agent:agent_A', '']));
    expect(await call(selfHosted(printed, 'agent_A'))).toBe(401);
    expect(await call(selfHosted(printed, 'agent_A', 'alice', { typ: 'JWT' }))).toBe(401);
    expect(await atApprover(printed, selfHosted(printed, 'agent_A', 'alice'))).toBeNull();
    const kit = printed.issuers.get(AGENTS)!;
    const forApprover = { sub: 'agent:agent_A', actor_sub: 'alice', aud: APPROVER };
    expect(await atApprover(printed, kit.mint(forApprover, { header: { typ: 'agent+jwt' } }))).toBeNull();

    const w = world();
    expect(await w.note(a.principal)).toBe('allow');
    expect(await w.note(b.principal)).toBe('deny');
    await expectPrivatePlansAndHolds(a.principal, b.principal);
    expect(overlap(b.principal, a.principal)).toBe('self');
  });

  it('an act claim fills the chain, leaves both keys, and an approver who is an actor is refused', async () => {
    const printed = await load('own-person');
    const call = await serve(printed);
    const plain = await seen(call, agentToken(printed, 'agent_A'));
    const acted = await seen(call, agentToken(printed, 'agent_A', { act: { sub: 'human:bob', iss: LOGIN } }));
    expect(acted.principal.delegation).toEqual([{ subject: 'human:bob', issuer: LOGIN }]);
    expect([acted.principal.userKey, acted.principal.quotaKey]).toEqual([plain.principal.userKey, plain.principal.quotaKey]);
    const bob = await atApprover(printed, humanToken(printed, 'bob'));
    expect(overlap(bob!.principal, plain.principal)).toBe('none');
    expect(overlap(bob!.principal, acted.principal)).toBe('self');
  });

  it('a grant (typ oauth-wag+jwt, or an audience that is the authorization server) is refused', async () => {
    const printed = await load('own-person');
    const call = await serve(printed);
    const kit = printed.issuers.get(AS)!;
    const claims = { sub: 'agent:agent_A', agent_id: 'agent_A', aud: MCP };
    expect(await call(kit.mint(claims, { header: { typ: 'oauth-wag+jwt' } }))).toBe(401);
    expect(await call(kit.mint({ ...claims, aud: AS }))).toBe(401);
  });
});
