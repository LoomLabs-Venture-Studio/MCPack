# Agents with their own identity

Some agents sign in as themselves, not as a person. MCPack accepts them with configuration alone. This page shows three ways to set it up and what each one means for limits, plans, holds and approvals.

A test runs the three configurations below exactly as printed, through `@llvs/mcpack-oidc` and MCPack's HTTP edge. The tokens in that test are made by MCPack's own test kit. **Nothing on this page has been run against a real authorization server or a hosted agent service.** The issuers, agent names, role names and tools are examples: put your own in.

## Two names for every caller

MCPack gives each verified caller two names. Which of your claims feed them decides almost everything.

| Name | Built from | What it is used for |
|---|---|---|
| `userKey`, the person or accountable party | The issuer, plus the person claim or your person resolver's answer | Rolling caps, approval thresholds that add up over a window, limits on open plans and waiting holds, self-approval |
| `quotaKey`, the exact caller | The issuer, tenant, `sub` and client ID | Which plans a caller may use, which holds it may check back on |

Despite its name, `quotaKey` isn't what rolling caps count by. They count by `userKey`.

For an agent with no person behind it, "person" means whoever you say is accountable: the agent itself, or an owner such as a team or a job. MCPack has no separate field for a department or a budget. `userKey` doesn't include the tenant, so give names that differ between tenants. Equal names under two issuers are two different parties.

Two things to check in your tokens first:

- **`sub` must differ from agent to agent.** `quotaKey` doesn't look at your agent claim. If your authorization server puts one service account in `sub` for many agents, and they share a client ID, they share one `quotaKey`: each can use the others' plans and check back on the others' holds.
- **The approver's client ID must differ from the agents'.** An approval is refused as self-approval when the approver's and the caller's client IDs match.

## Where these tokens come from

- **Through your authorization server** (for example a Workload Authorization Grant). The agent's short-lived grant goes to your authorization server, which issues an ordinary access token. MCPack only ever sees that access token. The specifications don't say which claims it holds: your authorization server decides. Read a real token before you choose claims. MCPack refuses the grant itself: its audience is the authorization server, and the standard grant `typ`, `oauth-wag+jwt`, isn't in the default list.
- **Signed by your own server** (self-hosted agents with an agent identity token). The agent sends the token to MCPack. Send it in `Authorization: Bearer`. MCPack reads no other header for a token. Anthropic has an option that puts the agent token in a header of its own (`agent_token_header`). With it, MCPack would take what is in `Authorization` for the caller: don't use that option with MCPack.

These services were new when this page was written (December 2026). Check their own documentation.

## Approvers are people

Give agents no approver role and no approver token. In all three configurations the verifier trusts the agent issuer only for the agents' audience. So an agent's token is refused at the approver endpoint, even if it names the approver audience. The examples give the role `approver` to people: name it as `approverRole` in your rulebook. Each human approver must be in the same tenant as the caller whose hold they decide. With `tenant: 'single'` the tenant is the `namespace`, so both issuers use `corp`.

## One authorization server for agents and people

The three configurations keep agents out of the approver endpoint because the agents' issuer isn't trusted for the approver audience. If one issuer signs in both agents and people, that protection is gone: its one entry lists both audiences. With the approver rule printed below (the issuer and the scope `approve`), an agent whose token has the approver audience and that scope gets the role `approver`, unless an earlier rule gives it another role. It could then approve another agent's hold.

- **Best:** use a separate issuer for agents or for people.
- **Otherwise, do all of this.** Your authorization server must never give an agent a token with the approver audience or the approver scope. The approver rule must also name a claim that only people carry, not the scope alone. Put that claim in the issuer's `claims`. An issuer is listed once, so it has one person source: use a resolver that answers for both agents and people.

## 1. Each agent is its own person

The simplest setup. Use it when no person or team answers for an agent's use.

<!-- runnable: own-person -->
```js
const verifier = await createOidcVerifier({
  issuers: [
    { issuer: 'https://as.example.com', audiences: ['https://tools.example.com/mcp'] },
    { issuer: 'https://login.example.com', audiences: ['https://tools.example.com/approver'] },
  ],
});

const roles = {
  support: { tools: ['whoami'] },
  billing: { tools: ['whoami'] },
  approver: { tools: [] },
};

const roleMapping = [
  { when: { issuer: 'https://as.example.com', claims: { agent_id: 'agent_A' } }, role: 'support' },
  { when: { issuer: 'https://as.example.com', claims: { agent_id: 'agent_B' } }, role: 'billing' },
  { when: { issuer: 'https://login.example.com', scopesAll: ['approve'] }, role: 'approver' },
];

const identity = {
  issuers: [
    { issuer: 'https://as.example.com', namespace: 'corp', tenant: 'single', person: { claim: 'agent_id' }, claims: ['agent_id'] },
    { issuer: 'https://login.example.com', namespace: 'corp', tenant: 'single', person: { claim: 'oid' } },
  ],
  resources: { mcp: 'https://tools.example.com/mcp', approver: 'https://tools.example.com/approver' },
  verifier,
};
```

- **Person:** the value of `agent_id`. A token without it is refused (HTTP 401). A claim such as `oid` that agent tokens don't carry would refuse every agent.
- **Quotas:** each agent has its own caps, thresholds and limits. Ten agents get ten allowances.
- **Plans:** an agent can use only the plans it declared.
- **Holds and check-backs:** an agent can check back only on its own holds. Another agent that knows the `hold_id` gets the generic refusal.
- **Self-approval:** agents are different persons. MCPack still refuses an approval between two that share a client ID. Where the client IDs differ, only the missing approver token and role stop one agent approving another.

## 2. Agents under an owner

Use it when a team or a job answers for several agents and should share one allowance.

<!-- runnable: owner -->
```js
const owners = new Map([
  ['agent_A', 'team-finance'],
  ['agent_B', 'team-finance'],
  ['agent_C', 'team-ops'],
]);

const verifier = await createOidcVerifier({
  issuers: [
    { issuer: 'https://as.example.com', audiences: ['https://tools.example.com/mcp'] },
    { issuer: 'https://login.example.com', audiences: ['https://tools.example.com/approver'] },
  ],
});

const roles = {
  support: { tools: ['whoami'] },
  billing: { tools: ['whoami'] },
  approver: { tools: [] },
};

const roleMapping = [
  { when: { issuer: 'https://as.example.com', claims: { agent_id: 'agent_A' } }, role: 'support' },
  { when: { issuer: 'https://as.example.com', claims: { agent_id: 'agent_B' } }, role: 'billing' },
  { when: { issuer: 'https://as.example.com', claims: { agent_id: 'agent_C' } }, role: 'billing' },
  { when: { issuer: 'https://login.example.com', scopesAll: ['approve'] }, role: 'approver' },
];

const identity = {
  issuers: [
    {
      issuer: 'https://as.example.com',
      namespace: 'corp',
      tenant: 'single',
      person: { resolver: (token) => owners.get(token.extra?.claims?.agent_id), version: 'owners-1' },
      claims: ['agent_id'],
    },
    { issuer: 'https://login.example.com', namespace: 'corp', tenant: 'single', person: { claim: 'oid' } },
  ],
  resources: { mcp: 'https://tools.example.com/mcp', approver: 'https://tools.example.com/approver' },
  verifier,
};
```

- **Person:** what the resolver returns. An agent the resolver doesn't know is refused (HTTP 401), and MCPack writes one line for the operator. So is a resolver that throws.
- **Quotas:** the owner's agents share one allowance. Here `agent_A` and `agent_B` share caps, thresholds and limits. `agent_C` has its own. One agent can use up what the others need.
- **Plans:** still per agent. Sharing an owner doesn't share a plan.
- **Holds and check-backs:** still per agent. `agent_B` can't check back on `agent_A`'s hold. The same call from each makes two holds.
- **Self-approval:** two agents of one owner count as the same person, so one can't approve the other's hold, even if it had an approver role.
- **The owner as an approver:** MCPack compares the issuer and the person together. If `team-finance` were a person, say Alice's `oid`, and Alice approved with a token from your login issuer, MCPack would not see that it is the same Alice. It would allow the approval. Decide who gets the approver role with that in mind.

**When the map changes,** change `version`. With a [manifest](manifest.md#code-hooks), change `hooks.personResolver` too and raise the generation: code can't be compared, so the version is what tells copies apart. A moved agent counts against its new owner from then on. What it used before stays counted against the old owner. A call already held runs under the person it was held for.

## 3. Self-hosted agents under single sign-on

The agent identity token can name the person who created the session, in `actor_sub`. This setup counts that person.

<!-- runnable: self-hosted -->
```js
const verifier = await createOidcVerifier({
  issuers: [
    {
      issuer: 'https://agents.example.com',
      audiences: ['https://tools.example.com/mcp'],
      typ: ['agent+jwt'],
      jwksUri: 'https://agents.example.com/.well-known/jwks.json',
      discovery: false,
    },
    { issuer: 'https://login.example.com', audiences: ['https://tools.example.com/approver'] },
  ],
});

const roles = {
  support: { tools: ['whoami'] },
  billing: { tools: ['whoami'] },
  approver: { tools: [] },
};

const roleMapping = [
  { when: { issuer: 'https://agents.example.com', claims: { agent_id: 'agent_A' } }, role: 'support' },
  { when: { issuer: 'https://agents.example.com', claims: { agent_id: 'agent_B' } }, role: 'billing' },
  { when: { issuer: 'https://login.example.com', scopesAll: ['approve'] }, role: 'approver' },
];

const identity = {
  issuers: [
    { issuer: 'https://agents.example.com', namespace: 'corp', tenant: 'single', person: { claim: 'actor_sub' }, claims: ['agent_id'] },
    { issuer: 'https://login.example.com', namespace: 'corp', tenant: 'single', person: { claim: 'oid' } },
  ],
  resources: { mcp: 'https://tools.example.com/mcp', approver: 'https://tools.example.com/approver' },
  verifier,
};
```

- **The `typ` line is needed.** Without `typ: ['agent+jwt']` these tokens are refused.
- **`aud` must equal `resources.mcp` exactly.** MCPack needs an `https` URL there, and compares it character by character: `https://tools.example.com` and `https://tools.example.com/` differ.
- **`jwksUri` with `discovery: false`** is for an issuer that publishes no discovery document. Remove both if yours does.
- **Person:** the value of `actor_sub`. **A token without it is refused.** Anthropic's documentation says it can be absent when tools are listed, on a subagent's calls, and in sessions made with a server API key. Those requests then fail with HTTP 401. A tool listing without `actor_sub` gets 401 too, so a client can end up with no tools at all: try it with your own agent service first. It also says `actor_sub` doesn't mean that person approved the call. If you can't accept the refusals, count the agent instead (configuration 1 with this `typ`).
- **Quotas:** one person's agents share one allowance.
- **More than one sign-on source:** MCPack doesn't read `actor_iss`. If more than one sign-on source is behind the agents' issuer, equal `actor_sub` values count as one person.
- **Plans, holds and check-backs:** per `quotaKey`: issuer, tenant, `sub` and client ID. Check what your tokens put in `sub`, as above.
- **Self-approval:** `actor_sub` comes under the agent issuer, and the person's own approver token under the login issuer. **MCPack does not connect them: the person could approve their own agent's hold** if they have the approver role. It does stop two of their agents approving each other.

## Delegation claims

If a token has an `act` claim, MCPack reads it as the chain of actors. Neither `userKey` nor `quotaKey` is built from the chain. An approval is refused as self-approval when the approver's issuer and `sub` match those of an actor in the caller's chain.

## What this does not give you

- An agent-only token names no person. MCPack can't add one.
- One budget per department across several owners. There is one person level.
- A way for an auditor to group an owner's agents from the evidence alone. Records name the exact caller (`quotaKey`, as a keyed digest), not the owner.

## What agents of one owner share

A session belongs to a person (`userKey`), not to an agent ([contracts §3.6](contracts.md#36-sessions-public-stable)). It holds the tools and data classes that were reached, the highest scores a detector gave, and which answers couldn't be checked. Agents with one `userKey` share one session:

- **What it gives you:** when one agent has read customer data, a rule can hold the email that another agent of the same owner wants to send through the same gate.
- **What it costs:** the rule goes by what was reached, not by what the email says, so a harmless email is held too. One agent's unchecked answer or high score counts for all of them.
- **What it doesn't do:** agents with different `userKey`s share nothing, so data passed from one to the other isn't noticed. MCPack doesn't recognise copied data.

[Sessions across a person's agents](sessions.md) shows how to set rules on this.
