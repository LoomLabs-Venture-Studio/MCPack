# Agent identity (WAG and agent identity tokens) and MCPack: research spike (2026-12-16)

Research plus one throwaway local probe. No product code or git state changed. Each finding is marked **[V]** verified (source given), **[P]** shown by the probe in section 3, or **[NV]** not verified.

## Summary

- **What Anthropic shipped.** Anthropic's agents can now prove which agent they are, instead of borrowing a person's login or a stored key. There are two routes. In the first (Workload Authorization Grant, "WAG"), Anthropic signs a short ticket naming the agent. The MCP server's authorization server trades it for an ordinary access token. In the second (self-hosted Managed Agents), the customer's own server signs a token naming the agent and sends it with each MCP call. **[V]**
- **Where MCPack sits.** On the WAG route MCPack is the resource server and only ever sees the access token the authorization server chose to issue. The MCP extension says so itself: "This extension adds no requirements for MCP servers." On the self-hosted route MCPack sees the agent's own token. **[V]**
- **What MCPack 2.0 does today.** It already verifies such tokens, with config only. But every principal needs a **person key** (`userKey`), and an agent-only token has no person. With `person: { claim: 'oid' }` such a token is refused. The two workable settings (the agent as its own person, or a `PersonResolver` that maps agents to an owner) both work, and the probe shows what each does to quotas and self-approval. **[P]**
- **The earlier discussion's three ideas are right, and 2.0 covers two and a half.** Agent is `subject` (plus `clientId`). Person is `userKey`. The accountable entity (a department's budget) has no field of its own: a resolver can make it the `userKey`, but then the person slot is overloaded and the real human is lost.
- **The freeze risk is small.** No required field is missing. The one thing to decide before the freeze is what `userKey` means, and whether `quotaKey` gains an actor. Everything else (an `actor` on `Principal`, a person or entity digest on evidence records, layered budgets) is optional and can wait for 2.x.

**Recommendation.**
- **Phase 22 docs:** add an "Agents with their own identity" page (config only; recipe in section 4a).
- **21B:** freeze without a new `Principal` field, but write down two meanings now (section 5).
- **2.1:** layered budgets plus a WAG example with an external authorization server. Estimate: M, about 8 to 12 engineer-days. Needs a real authorization server in the example, so it carries the most uncertainty.

---

## 1. Checking the earlier claims

| # | Claim | Result |
|---|---|---|
| 1 | WAG covers agents acting on their own; human delegation is out of scope | **True [V].** The IETF draft's abstract: "Access on behalf of a user or other principal is out of scope." Anthropic's docs: use WAG "when an agent doesn't act for any one user"; for an agent acting for a user, "store that user's token instead" (an `mcp_oauth` vault credential). |
| 2 | The MCP extension adds no resource-server requirements | **True [V].** Quote above. It puts the `resource` and audience duties on the authorization server. The server then validates access tokens "as defined in MCP Authorization". |
| 3 | MCPack needs agent, person and accountable entity | **Sound as analysis [NV as a requirement].** No source asks for it. The sources show the need: tokens name an agent (and an organisation), almost never a person, and never a department. |
| 4 | Datadog and PostHog support WAG | **Claimed by Anthropic's own announcement [V that it says so], not independently checked [NV].** The article (dated 2026-12-08) says Datadog and PostHog "support WAG in their MCP servers", that CVS Health uses it, that Defakto supports it as an identity provider and that Okta "is building support". |

Status words matter. WAG is in public beta in Claude Tag and private beta in Managed Agents. The IETF draft is individual and informational, "not endorsed by the IETF", at revision **-02** (2026-11-02, expires 2027-05-06). The page lists no newer revision. The MCP extension sits under `specification/experimental/` and states no formal status. **[V]**

## 2. What the token MCPack receives carries

Three different tokens are in play. Only the last two can reach MCPack.

### 2.1 The grant itself (never sent to MCPack)

Sent to the authorization server's token endpoint as an RFC 7523 JWT bearer grant. **[V]**

| Item | Managed Agents grant | Claude Tag identity token |
|---|---|---|
| Header `typ` | `oauth-wag+jwt` (required by the draft) | not stated on the pages read **[NV]** |
| `alg` | `ES256` | `ES256` only |
| `iss` | customer issuer, `https://identity.anthropic.com/issuers/iss_...` | `https://identity.anthropic.com/agents` (one issuer for all organisations) |
| `sub` | `wimse://identity.anthropic.com/issuers/<issuer id>/agent/<agent id>` | `wimse://identity.anthropic.com/org/<org id>/agent/<agent id>` |
| `aud` | the authorization server's issuer, one value | one-element array: the gateway or authorization server |
| Agent, organisation | `agent_id`, `tenant`, `workspace`, `platform`, optional `nickname`, `scope`, `aud_tenant` | `agent_id`, `tenant`, `profile_id`, and for Slack `platform`, `slack_workspace_id`, `slack_channel_id` |
| Person | none | none: "The token carries no claim that names the person behind the request"; `actor_sub`, `platform_user_id`, `account_id` are reserved and absent |
| Lifetime | at most 45 s | 10 min |

Rules that bear on MCPack: a grant is not an access token, and its `aud` is the authorization server, so MCPack's exact-audience check already refuses it. The default accepted `typ` list in `@llvs/mcpack-oidc` is `at+jwt` and `JWT`, so `oauth-wag+jwt` is refused twice over. **[V from code]**

### 2.2 The access token after a WAG exchange (what MCPack sees)

- **The specs say almost nothing about it. [V]** The IETF draft "does not specify the access token's format or claims". It only says the authorization server issues it under its own policy and should not let it outlive the assertion "by a significant period". The extension requires it to be audience-restricted to the MCP server named in `resource`. Anthropic's page says: "validate the access token as you would any other".
- **So the claims are the authorization server's choice.** Which of `sub`, `act`, `azp` or `client_id`, an agent ID or an organisation appear depends on how that server is configured. Anthropic's example response shows only `access_token`, `token_type`, `expires_in` and `scope`, with `expires_in` of 300. Anthropic does not decide the access token's claims. **[V]**
- **Not specified anywhere I read:** `act` and `may_act` (the draft does not mention either; it says only that the grant "is intended to compose with delegation mechanisms in which the workload is the actor"), `azp`, `client_id`. **[V]**
- **Consequence for MCPack.** An operator must read their own authorization server's tokens and map them. A typical RFC 9068 token (`typ: at+jwt`, `sub`, `client_id`, `scope`) fits MCPack's defaults **[NV, from the standard, not from a WAG source]**. A server that copies the grant's agent ID into the token's `sub` or a custom claim makes the agent visible; one that puts a service-account name there hides the agent.
- Anthropic's advice to authorization servers: "Identify an agent by the combination of `iss` and `sub`, and don't use `nickname` for authorization." **[V]**

### 2.3 The self-hosted agent identity token (sent straight to MCPack)

From the self-hosted agent-identity page. **[V]**

- **Header and signature:** `typ` must be `agent+jwt`; for an RSA key, `RS256`. Keys are published at `<issuer>/.well-known/jwks.json` (or at `jwks_uri` if set).
- **Claims named by the page:** `iss` (the customer's own issuer URL), `aud` (the receiver's audience, such as `https://mcp-gateway.example.com`), `exp`, `iat`, `jti`, `token_use` (must be `agent`), `agent_id`. Under single sign-on a tool-call token may also carry `actor_sub` and `actor_iss`, naming the person who created the session. The `sub` format and any `azp` or `act` claim are **not stated** on the page **[NV]**.
- **Lifetime:** "at most 5 minutes by default". A new token is signed for each tool listing or call, and a repeated `jti` must be accepted.
- **How it arrives:** `Authorization: Bearer <token>` (`auth: agent_token`), or in an `Agent-Identity-Token` header next to a vault credential (`agent_token_header`). MCPack's HTTP edge reads only `Authorization` (`src/transport/http-edge.ts:764`), so the second form means MCPack would see the vault credential, not the agent token. Use the first form. **[V from code]**
- **Person caveat, quoted:** "`actor_sub` doesn't mean that the caller approved the call. The model chooses each call." It can be absent on tool listings, on a subagent's calls, and on every token of a session created with the server API key. "If a rule depends on the caller, refuse a tool call that has no `actor_sub`."
- **Access rule:** "Base each agent's access rules on the `agent_id` claim", because "any agent's author can ask for a token for the receiver's audience".

### 2.4 Vaults (for completeness)

A vault holds credentials per MCP server URL. Three types reach MCP servers: `mcp_oauth` (a person's OAuth token, refreshed by Anthropic), `static_bearer` (a fixed token) and `wag`. A `wag` credential names the server and optional `scope` and `aud_tenant`, "not which agent is calling": each agent's grant carries its own agent ID and each agent gets its own access token. Credentials match by normalised URL. **[V]** For MCPack, `mcp_oauth` is the human-delegation route (an ordinary person token, `person: { claim: 'oid' }` as today), `static_bearer` is a shared secret (one identity for everyone using it), `wag` is the agent route.

## 3. What MCPack 2.0 does with such a token

### 3.1 From the code **[V from code, `MCPack-21a` worktree]**

- **`TrustedIssuerConfig`** (`src/identity/config.ts`): `issuer`, `namespace`, `tenant` (`'single'` or a claim), `person` (required), `publicSubjects`, `claims` (allowlist copied to `Principal.claims`). `PersonSource` is `{ claim }` or `{ resolver, version }`. `person: { claim: 'sub' }` is refused at startup unless `publicSubjects: true` and the issuer's discovery metadata lists `public` subject types (RT-03), because a pairwise `sub` is not a person across clients.
- **`mapVerifiedToken`** (`src/identity/principal.ts`): `quotaKey = JSON([issuer, tenant, subject, clientId])` and `userKey = JSON([issuer, person])`. A token with no person value is refused (HTTP 401). `delegation` is filled **only** from the token's `act` chain (RFC 8693), nearest actor first, at most 8 hops, a malformed hop refuses the token. `may_act` is never read. `azp` and `client_id` only feed `clientId` (in the OIDC verifier, `client_id` then `azp`).
- **Verifier** (`packages/mcpack-oidc`): accepts `at+jwt` and `JWT` by default, other `typ` values through the `typ` option; reads `act`, `sub`, `iss`, `aud` and the whole payload (`extra.claims`); `clientIdClaims` and `scopeClaims` are configurable. It accepts ES256, ES384, RS256, PS256 and EdDSA. A token with no `exp` or a lone-surrogate string is refused.
- **Role mapping** (`src/identity/role-mapping.ts`): conditions are `issuer`, `tenant`, `subject` (exact only, no prefix), scopes, and allowlisted `claims`. So a per-agent role works today through `subject` or an allowlisted `agent_id` claim. A "whole organisation" rule needs `tenant` or a claim.
- **Limits** (`src/identity/limits.ts`, `PERSISTED_LIMITS`): subject 256 bytes, `quotaKey` and `userKey` 2,048 bytes, 8 hops, 128 scopes. A resolver's `Principal` is deep-copied and **unknown fields are dropped**, so a field added in 2.x would need core code to carry it. That is additive work, not a break.
- **What keys on what.** Per-person rolling caps, cumulative approval-threshold windows and per-person admission limits key on `userKey` (`src/pipeline/stages.ts:695`, `src/pipeline/reserve.ts:652`, `src/plans/plan-store.ts`). Plans, idempotency keys and hold de-duplication key on `quotaKey` (`principalDigest`, `dedupeKeyOf`, `idempotencyKeyOf`). Evidence on a call carries a digest of `quotaKey` as `principalKey` (`src/contracts.ts`, `CallerEvidenceRecord`), and `delegation` strings. It carries no digest of `userKey` except on approvals (`approverKey`). **So an auditor cannot group evidence by person or entity today.**
- **Rule AR** (`src/approvals/rule-ar.ts`): an approval is refused as self-approval if approver and caller share the person key, any identity (`iss` + `sub`, or a delegation hop), or the OAuth client ID. If two tokens' issuers differ and an issuer-less hop on one side matches the other's subject, the identity is "ambiguous" and refused too.

### 3.2 Probe **[P]**

Script and output are in section 7. It runs a build-mode server over HTTP (no journal), a real `createOidcVerifier` against the test kit's issuer, and real tokens minted at run time (no key literals). Results:

| Case | Setting | Result |
|---|---|---|
| (a) | agent-only token, `person: { claim: 'oid' }` | **Refused, HTTP 401.** The same token plus an `oid` claim is accepted. |
| (b) | `person: { claim: 'agent_id' }` | Works. Two agents get two `userKey`s and two `quotaKey`s: each agent is its own person with its own caps. |
| (c) | `PersonResolver`: agent ID to owner | Works. Agents A and B share one `userKey` (`team-finance`), while each keeps its own `subject` and `quotaKey`. An agent the resolver does not know is refused (one operator log line, HTTP 401). |
| (d) | self-hosted `agent+jwt`, no `client_id`, no scope | Refused with the default `typ` list; accepted with `typ: ['agent+jwt']` and `person: { claim: 'actor_sub' }`; refused when `actor_sub` is absent. |

Also shown: a token with an `act` claim fills `Principal.delegation`.

**Self-approval check (real `identityOverlap` on the probe's principals).** I did not run a live hold, which needs a rulebook, keys and a journal; this runs the function rule AR calls on the keys a hold stores. Results:

| Approver and caller | Verdict |
|---|---|
| (c) B approves A's hold, same owner, same `client_id` | `self` |
| (c) B approves A's hold, same owner, **different** `client_id` | `self` (the shared `userKey`) |
| (c) C approves A's hold, other owner, same `client_id` | `self` (shared client) |
| (c) C approves A's hold, other owner, different `client_id` | `none` |
| (b) B approves A's hold, own persons, different `client_id` | `none` |
| a human (own `oid`) approves A's hold | `none` |

**Is that right or a hazard?** Mixed.
- **Right** that two agents of one owner cannot approve each other: sharing a `userKey` is exactly the "same accountable party" case rule AR protects.
- **A hazard** in (b), and in (c) across owners: an agent can approve another agent's hold whenever their client IDs differ. WAG tokens may all share one client or have none, so this depends on the authorization server. Nothing in 2.0 stops an *agent* from being an approver; the guard is the approver listener's separate audience (an agent's MCP token is refused there) plus the role mapping. Operators must map the approver role only for tokens that carry a human claim. State that in the docs.
- **Over-strict in one direction:** if every agent shares one `client_id`, all agents count as "self" to each other. Safe, but surprising.

## 4. Gaps, split by where they belong

Board decision D6 holds: MCPack verifies callers and never issues identity. No authorization server, no credential store, no agent registry, and core keeps zero runtime dependencies. Nothing below breaks that.

### 4a. 2.0 docs (Phase 22): config only

A recipe an operator can follow today:
1. **Pick the agent claim.** Authorization-server tokens: whatever carries the agent ID (often `sub`). Self-hosted: `agent_id`. Add it to `claims`.
2. **Pick the person source.**
   - Agents with no human: `person: { claim: '<agent claim>' }` (case b), simplest, per-agent caps.
   - An owner or team with a shared allowance: a `PersonResolver` mapping agent to owner (case c). Bump `version` when the map changes (it feeds the configuration fingerprint).
   - Self-hosted with single sign-on: `actor_sub`, with the caveat in 2.3, and plan for tokens without it being refused.
3. **Set `typ`** to `['agent+jwt']` for self-hosted tokens; the default list suits RFC 9068 access tokens.
4. **Set `resources.mcp`** equal to the token's `aud` exactly. The self-hosted example audience is a bare host; MCPack needs the same string.
5. **Use `jwksUri` with `discovery: false`** for the self-hosted issuer unless its discovery document is published **[NV: the page says it exports `.well-known/` files and names only `jwks.json`]**.
6. **Map roles** by `subject` (exact) or an allowlisted `agent_id` claim; keep approver roles for human tokens only.
7. **Say what it does not give:** no person behind an agent-only token; the accountable-entity budget is the resolver's `userKey`, which also becomes the self-approval identity; the access token's claims are the authorization server's choice.

Also document that MCPack never sees the WAG grant, and which `typ` values it refuses.

### 4b. The Phase 21B contracts freeze

Question: does `Principal`, or the evidence, need an agent or actor field or delegation semantics first?

| Change | Kind | Needed before the freeze? |
|---|---|---|
| Optional `Principal.actor` (the agent, derived from the nearest `act` hop or a configured agent claim) | Additive (optional member) | No. Core would need to carry it past `admitPrincipal`, which drops unknown members; no stored value changes. |
| Optional `personKey` / `entityKey` digest on evidence records | Additive | No. Old records stay valid; chains already hash whatever members a record has. |
| Layered budgets (agent, person, entity) as new counters | Additive (new stored keys) | No. |
| `Principal.userKey` meaning ("person", or "accountable party") | **Semantic.** The type is the same, the use is not. | **Yes.** A later rename (`budgetKey` to `quotaKey` already cost a reader shim) is a break. Decide the word now. |
| `quotaKey`'s formula `[issuer, tenant, subject, clientId]` | **Shape of a persisted value** | **Yes, decide.** Under human delegation (`sub` is the person, `act` the agent) two agents acting for one person share a `quotaKey` unless their `clientId`s differ, so they share plans and hold de-duplication. Adding the nearest actor to the key changes every stored key, so it can't be done in 2.x without resetting plans. |
| Rule AR's identity set | Behaviour | Only to confirm the hop and client checks stay as they are. |

The only items that cannot wait are the two semantic or formula decisions. See Q15 in section 5.

### 4c. 2.1

- **Layered budgets.** Today there are two layers and the second is overloaded. Add an optional entity layer: a resolver (or claim) that names the accountable entity, a separate counter keyed on it, and the finance example (ten agents, one daily allowance). The rule: the strictest layer wins, like the existing "floors hold" invariant.
- **A WAG example** with an external authorization server (for instance Keycloak, which Anthropic documents for the self-hosted route) in a credential-free local run, in the style of `npm run example:e2e`. Needs a real server in CI or a faithful fake; the fake would prove only that MCPack accepts what the fake issues.
- **Docs-site recipes** for the human-delegation route (vault `mcp_oauth`).

## 5. The 21B question, ready to paste

### Q15. Agents with their own identity: do `Principal` and the evidence need a field before ADR-004 is frozen? (AGENT-IDENTITY-SPIKE 3 and 4b)

**Why it matters.** Anthropic's agents can now present their own identity (a Workload Authorization Grant exchanged for an access token, or a self-hosted agent identity token). Such a token names an agent and an organisation, not a person. MCPack needs a person key on every principal, so an operator today uses the agent as the person or a resolver that maps agents to an owner. The probe shows both work, and that rule AR still refuses agents of one owner approving each other. Two things can't be changed after the freeze without breaking stored values: what `userKey` means, and what goes into `quotaKey`.

| Option | Consequence |
|---|---|
| **(a) Freeze with no new field. Write down that `userKey` is the *accountable key*: a person, or an agent's owner chosen by a resolver, and that new optional members (`Principal.actor`, a person or entity digest on evidence, an entity budget layer) may be added in 2.x. Keep `quotaKey` as it is** | No code change. Agents work today. Under human delegation, agents acting for one person share plans. An auditor can't group evidence by person until 2.1 |
| (b) As (a), and add optional `Principal.actor` and an optional `personKey` digest on caller evidence records now | Small change (carry the member past `admitPrincipal`, write the digest, new test and conformance cases). Closes the audit gap in 2.0. Costs a day or two in Phase 21B for a field nobody asked for yet |
| (c) Add the nearest actor to `quotaKey` now | Separates two agents acting for one person. A stored-value change we'd make before any release: no migration, but it breaks "stable across token refresh" if the actor claim varies between tokens. Needs a real authorization server's tokens to check; we have none |

**Recommendation: (a).** Nothing is released, nobody has asked for an actor field, and the 2.x rule already lets us add optional members. The hazards are in the docs, not the shapes. Take (b) only if the board wants evidence grouped by owner in 2.0. Do not take (c) without seeing real tokens. Whichever is chosen, put in the freeze text that `userKey`'s meaning and `quotaKey`'s formula are stable, and that a resolver-supplied `userKey` may name an entity, not a human.

## 6. What isn't verified

1. The claims of an access token after a WAG exchange. No source specifies them; I assumed an RFC 9068-shaped token as the likely case.
2. Whether the self-hosted agent token has `sub`, `azp` or `act`, and its exact `sub` format. The page names `agent_id`, `token_use`, `actor_sub`, `actor_iss`.
3. Whether the self-hosted issuer publishes an OIDC discovery document.
4. The Datadog and PostHog claim beyond Anthropic's own announcement.
5. Whether the IETF draft has moved past -02 (the page lists none).
6. Rule AR's behaviour on a live hold: the probe ran the overlap function, not a hold.
7. Real clients and real authorization servers. Nothing here ran against Managed Agents, Claude Tag or Keycloak. The probe's tokens are made by MCPack's test kit and shaped from the docs.
8. The Claude Tag identity token's header `typ`.

## 7. Reproduction

Script (throwaway, kept outside the repo; run with `MCPACK_ROOT=<worktree> npx tsx probe.mts` from the worktree, where `npm ci` has run). It builds its test keys at run time.

```ts
// Throwaway probe: how MCPack 2.0 treats agent-only tokens (WAG-style access tokens). Not committed.
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
const W = process.env.MCPACK_ROOT!; // the worktree root
const { TestIssuer, startIssuerServer, AUDIENCE_MCP, AUDIENCE_APPROVER } = await import(`${W}/test/support/identity-kit.ts`);
const { createOidcVerifier } = await import(`${W}/packages/mcpack-oidc/src/index.ts`);
const { createMCPackServer } = await import(`${W}/src/index.ts`);
const { callerKeysOf } = await import(`${W}/src/holds/hold-store.ts`);
const { identityOverlap } = await import(`${W}/src/approvals/rule-ar.ts`);
const { keyCheckValue } = await import(`${W}/src/keys/provider.ts`);
void TestIssuer;

const bytes = new Uint8Array(randomBytes(32));
const ring: any = Object.freeze({ active: Object.freeze({ id: 'k1', key: bytes, checkValue: keyCheckValue(bytes) }), retired: [], byId: () => undefined });

const OWNERS: Record<string, string> = { agent_A: 'team-finance', agent_B: 'team-finance', agent_C: 'team-ops' };
const AGENT_BASE = 'wimse://identity.example.test/issuers/iss_demo/agent/';
// WAG-shaped access token claims as an authorization server might issue them (the AS decides; see the note).
const agentClaims = (id: string) => ({ sub: AGENT_BASE + id, agent_id: id, client_id: 'wag-client', scope: 'mcp' });

async function run(label: string, person: any, oidc: any = {}) {
  const issuers = await startIssuerServer();
  const issuer = issuers.addIssuer('e');
  const verifier = await createOidcVerifier({ issuers: [{ issuer: issuer.issuer, audiences: [AUDIENCE_MCP, AUDIENCE_APPROVER], ...oidc }], allowInsecureLocalhost: true });
  const server = await createMCPackServer({
    name: 'probe', version: '1.0.0',
    roles: { agent: { tools: ['who'] } },
    roleMapping: [{ when: {}, role: 'agent' }],
    identity: {
      issuers: [{ issuer: issuer.issuer, namespace: 'corp', tenant: 'single', person, claims: ['agent_id'] }],
      resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER }, verifier,
    },
    tools: [{ name: 'who', description: 'show principal', inputSchema: { type: 'object', properties: {} },
      handler: (_a: unknown, ctx: any) => JSON.stringify({ q: ctx.principal.quotaKey, u: ctx.principal.userKey, sub: ctx.principal.subject, delegation: ctx.principal.delegation }) }],
  } as any);
  const listener = await server.createHttpListener({ allowedHosts: ['127.0.0.1'] });
  await new Promise<void>((r) => listener.server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(listener.server.address() as AddressInfo).port}/mcp`;
  const call = async (token: string) => {
    const res = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'who', arguments: {} } }) });
    const text = await res.text();
    return { status: res.status, body: text };
  };
  const out = { issuer, call, close: async () => { await listener.close(); await server.destroy?.(); await issuers.close(); } };
  console.log(`\n=== ${label}`);
  return out;
}
const show = (r: { status: number; body: string }) => {
  if (r.status !== 200) return `HTTP ${r.status}`;
  const m = /data: (.*)/.exec(r.body); const j = JSON.parse(m ? m[1]! : r.body);
  const t = j.result?.content?.[0]?.text; return t ? JSON.parse(t) : j;
};
const principalOf = (r: any) => ({ issuerless: 0, ...r });

// (a) agent-only token, person claim `oid`
{
  const s = await run('(a) agent-only token, person: { claim: "oid" }', { claim: 'oid' });
  const t = s.issuer.mint(agentClaims('agent_A'), { omit: ['oid'] });
  console.log('agent token (no oid):', show(await s.call(t)));
  console.log('same token plus an oid claim:', JSON.stringify(show(await s.call(s.issuer.mint({ ...agentClaims('agent_A'), oid: 'someone' })))).slice(0, 160));
  await s.close();
}
// (b) each agent is its own person
const principals: Record<string, any> = {};
{
  const s = await run('(b) person: { claim: "agent_id" }', { claim: 'agent_id' });
  for (const id of ['agent_A', 'agent_B']) {
    const r = show(await s.call(s.issuer.mint(agentClaims(id), { omit: ['oid'] })));
    console.log(id, r); principals[id] = r;
  }
  console.log('userKeys differ:', principals.agent_A.u !== principals.agent_B.u, '| quotaKeys differ:', principals.agent_A.q !== principals.agent_B.q);
  await s.close();
}
// (c) resolver maps agent ids to an owner
const pc: Record<string, any> = {};
const full: Record<string, any> = {};
{
  const resolver = (t: any) => { const id = t.extra?.claims?.agent_id; return typeof id === 'string' ? OWNERS[id] : undefined; };
  const s = await run('(c) PersonResolver: agent_id -> owner team', { resolver, version: 'owners-1' });
  for (const id of ['agent_A', 'agent_B', 'agent_C', 'agent_unknown']) {
    const r = show(await s.call(s.issuer.mint(agentClaims(id), { omit: ['oid'] })));
    console.log(id, r); pc[id] = r;
  }
  console.log('A and B share userKey:', pc.agent_A.u === pc.agent_B.u, '| quotaKeys differ:', pc.agent_A.q !== pc.agent_B.q, '| C differs from A:', pc.agent_C.u !== pc.agent_A.u);
  // delegation: a token whose sub is a person and whose act names the agent
  const d = show(await s.call(s.issuer.mint({ ...agentClaims('agent_A'), act: { sub: 'agent_A', iss: 'https://identity.example.test' } }, { omit: ['oid'] })));
  console.log('token with act claim -> delegation:', JSON.stringify(d.delegation));
  await s.close();
}
// Self-approval check (rule AR rule 4) with the real functions and the real principals
const P = (o: any, id: string) => ({ kind: 'verified', issuer: 'https://i.example', subject: AGENT_BASE + id, clientId: 'wag-client', tenant: 'corp', delegation: [], scopes: [], quotaKey: o.q, userKey: o.u });
const verdict = (a: any, b: any) => identityOverlap(callerKeysOf(ring, a), callerKeysOf(ring, b));
console.log('\n=== rule AR rule 4 (self-approval), real identityOverlap on these principals');
const withClient = (o: any, id: string) => ({ ...P(o, id), clientId: 'client-' + id });
console.log('(c) agent_B approves agent_A hold (same owner, same client_id):', verdict(P(pc.agent_B, 'agent_B'), P(pc.agent_A, 'agent_A')));
console.log('(c) agent_C approves agent_A hold (other owner, same client_id):', verdict(P(pc.agent_C, 'agent_C'), P(pc.agent_A, 'agent_A')));
console.log('(c) agent_B approves agent_A hold (same owner, distinct client_ids):', verdict(withClient(pc.agent_B, 'agent_B'), withClient(pc.agent_A, 'agent_A')));
console.log('(c) agent_C approves agent_A hold (other owner, distinct client_ids):', verdict(withClient(pc.agent_C, 'agent_C'), withClient(pc.agent_A, 'agent_A')));
console.log('(b) agent_B approves agent_A hold (own persons, same client_id):', verdict(P(principals.agent_B, 'agent_B'), P(principals.agent_A, 'agent_A')));
console.log('(b) agent_B approves agent_A hold (own persons, distinct client_ids):', verdict(withClient(principals.agent_B, 'agent_B'), withClient(principals.agent_A, 'agent_A')));
const human = { ...P({ q: 'hq', u: JSON.stringify(['https://i.example', 'oid-human']) }, 'human'), subject: 'human-sub', clientId: 'approver-app' };
console.log('human (oid) approves agent_A hold:', verdict(human, withClient(pc.agent_A, 'agent_A')));

// (d) self-hosted agent identity token: header typ agent+jwt, token_use agent, agent_id, actor_sub only with SSO, no client_id, no scope
const agentTok = (extra: Record<string, unknown>) => ({ sub: 'agent_X', agent_id: 'agent_X', token_use: 'agent', ...extra });
const hdr = { typ: 'agent+jwt' };
{
  const s = await run('(d1) agent+jwt token, default typ list', { claim: 'actor_sub' });
  console.log('default typ list:', show(await s.call(s.issuer.mint(agentTok({ actor_sub: 'alice' }), { omit: ['oid', 'client_id', 'scope'], header: hdr }))));
  await s.close();
  const t = await run('(d2) typ: ["agent+jwt"], person: { claim: "actor_sub" }', { claim: 'actor_sub' }, { typ: ['agent+jwt'] });
  const r1 = show(await t.call(t.issuer.mint(agentTok({ actor_sub: 'alice' }), { omit: ['oid', 'client_id', 'scope'], header: hdr })));
  console.log('with actor_sub:', r1);
  console.log('without actor_sub (tool listing, subagent, API-key session):', show(await t.call(t.issuer.mint(agentTok({}), { omit: ['oid', 'client_id', 'scope'], header: hdr }))));
  await t.close();
}
```

Output (the issuer ports are random):

```text
MCPack: no journal configured: decisions are not recorded.

=== (a) agent-only token, person: { claim: "oid" }
agent token (no oid): HTTP 401
same token plus an oid claim: {"q":"[\"http://127.0.0.1:44377/e\",\"corp\",\"wimse://identity.example.test/issuers/iss_demo/agent/agent_A\",\"wag-client\"]","u":"[\"http://127.0.0.1:44377/e\

=== (b) person: { claim: "agent_id" }
agent_A {
  q: '["http://127.0.0.1:37389/e","corp","wimse://identity.example.test/issuers/iss_demo/agent/agent_A","wag-client"]',
  u: '["http://127.0.0.1:37389/e","agent_A"]',
  sub: 'wimse://identity.example.test/issuers/iss_demo/agent/agent_A',
  delegation: []
}
agent_B {
  q: '["http://127.0.0.1:37389/e","corp","wimse://identity.example.test/issuers/iss_demo/agent/agent_B","wag-client"]',
  u: '["http://127.0.0.1:37389/e","agent_B"]',
  sub: 'wimse://identity.example.test/issuers/iss_demo/agent/agent_B',
  delegation: []
}
userKeys differ: true | quotaKeys differ: true

=== (c) PersonResolver: agent_id -> owner team
agent_A {
  q: '["http://127.0.0.1:46851/e","corp","wimse://identity.example.test/issuers/iss_demo/agent/agent_A","wag-client"]',
  u: '["http://127.0.0.1:46851/e","team-finance"]',
  sub: 'wimse://identity.example.test/issuers/iss_demo/agent/agent_A',
  delegation: []
}
agent_B {
  q: '["http://127.0.0.1:46851/e","corp","wimse://identity.example.test/issuers/iss_demo/agent/agent_B","wag-client"]',
  u: '["http://127.0.0.1:46851/e","team-finance"]',
  sub: 'wimse://identity.example.test/issuers/iss_demo/agent/agent_B',
  delegation: []
}
agent_C {
  q: '["http://127.0.0.1:46851/e","corp","wimse://identity.example.test/issuers/iss_demo/agent/agent_C","wag-client"]',
  u: '["http://127.0.0.1:46851/e","team-ops"]',
  sub: 'wimse://identity.example.test/issuers/iss_demo/agent/agent_C',
  delegation: []
}
MCPack: the PersonResolver (version "owners-1") of a trusted issuer in namespace "corp" gave no person key, so the token was refused.
agent_unknown HTTP 401
A and B share userKey: true | quotaKeys differ: true | C differs from A: true
token with act claim -> delegation: [{"subject":"agent_A","issuer":"https://identity.example.test"}]

=== rule AR rule 4 (self-approval), real identityOverlap on these principals
(c) agent_B approves agent_A hold (same owner, same client_id): self
(c) agent_C approves agent_A hold (other owner, same client_id): self
(c) agent_B approves agent_A hold (same owner, distinct client_ids): self
(c) agent_C approves agent_A hold (other owner, distinct client_ids): none
(b) agent_B approves agent_A hold (own persons, same client_id): self
(b) agent_B approves agent_A hold (own persons, distinct client_ids): none
human (oid) approves agent_A hold: none

=== (d1) agent+jwt token, default typ list
default typ list: HTTP 401

=== (d2) typ: ["agent+jwt"], person: { claim: "actor_sub" }
with actor_sub: {
  q: '["http://127.0.0.1:41463/e","corp","agent_X",""]',
  u: '["http://127.0.0.1:41463/e","alice"]',
  sub: 'agent_X',
  delegation: []
}
without actor_sub (tool listing, subagent, API-key session): HTTP 401
```

## Sources

- https://claude.com/resources/articles/workload-authorization-grant
- https://platform.claude.com/docs/en/managed-agents/workload-authorization-grants
- https://platform.claude.com/docs/en/managed-agents/self-hosted/workload-authorization-grants
- https://platform.claude.com/docs/en/managed-agents/accept-workload-authorization-grants
- https://platform.claude.com/docs/en/managed-agents/self-hosted/agent-identity
- https://platform.claude.com/docs/en/managed-agents/vaults
- https://platform.claude.com/docs/en/managed-agents/mcp-connector
- https://claude.com/docs/claude-tag/admins/federated-access/authorization-server
- https://claude.com/docs/claude-tag/admins/federated-access/token-reference
- https://datatracker.ietf.org/doc/html/draft-carleton-workload-authz-grant-02
- https://github.com/modelcontextprotocol/ext-auth/blob/main/specification/experimental/workload-identity-federation.mdx
- Repo: `src/identity/{config,principal,role-mapping,limits}.ts`, `src/contracts.ts`, `src/approvals/rule-ar.ts`, `src/pipeline/{stages,reserve}.ts`, `packages/mcpack-oidc/src/{index,jws}.ts`, `docs/contracts.md` section 0.4, `test/support/identity-kit.ts`
