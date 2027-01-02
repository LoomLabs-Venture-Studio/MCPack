# Sessions across a person's agents (v2.0)

One person often works through several agents. One reads customer records, another sends email. A rule that looks at one call at a time can't see that the two are connected. A **session** is what MCPack remembers about one person between calls, so that a rule can.

> **Status.** v2.0 is in progress and not on npm yet (`npm install @llvs/mcpack` installs 1.1.x).

This page is for the person who runs the gate. The exact rules are in [contracts §3.6](contracts.md#36-sessions-public-stable) and [§3.5](contracts.md#35-the-response-hook-public-stable).

## What a session is

There is one session per person (`userKey`), shared by every agent, client and copy of one deployment that acts for them. A deployment is one gate and its copies.

**Two gates never share a session, whatever the person.** A rule from one tool to another works only when the same gate serves both: a server you [build or wrap](proxy.md) that has both, or a [proxy gate](proxy.md#several-tool-servers-and-your-own-tools) with both tool servers behind it, your own tools included. If customer records are in one server and email is in another, each behind its own gate, nothing is held and nothing warns.

A session holds:

- the tools they reached, and those tools' data classes;
- the highest score a detector gave each thing, if you have a detector;
- which earlier answers couldn't be checked.

A session is **in use** only when your rulebook labels a tool with `dataClasses` or has a session condition, or your risk engine has `evaluateResponse`. Otherwise MCPack keeps none. It lasts until 24 hours, and up to one more minute, after the person's last activity. There is no reset button and no setting for the 24 hours.

Sessions live in the [journal](journal.md#peoples-sessions-and-the-principal-key), so every copy of a deployment on one machine sees the same ones. They are kept across restarts.

## Before you start

The rulebook below doesn't run on its own. In watch mode as much as in enforce mode it needs a sealed [manifest](manifest.md) (the rulebook goes in it, not in `config.rulebook`), [deployment keys](manifest.md#configuration) and a [journal](journal.md) (`journal.dir`). Every role the rulebook names as an approver (`privacy` here) must be in your `roles`. See [approvals](approvals.md) for how a held call gets decided, and [enforce mode](enforce-mode.md) for what enforce mode adds.

## A rulebook

```js
const rulebook = {
  version: 1,
  planApproverRole: 'privacy',
  planCaps: {},
  tools: {
    // What this tool's answers carry. Dispatching it adds the label to the person's session.
    read_customer: { needsPlan: false, sideEffects: 'none', dataClasses: ['pii'] },
    // Held for a person once any agent of the same person has reached `pii`.
    send_email: {
      needsPlan: false,
      effect: 'sends an email',
      hold: { approverRole: 'privacy', when: [{ id: 'after_pii', session: 'reached', dataClass: 'pii' }] },
    },
  },
};
```

`session: 'reached'` and `session: 'unscreened'` are the only two conditions. Put them in `hold.when` to ask a person, or in `denyIf` to refuse. A hold still needs an `effect`. A call never sees its own tool's labels or its own answer: both conditions look at earlier calls.

- **`reached`** holds once an earlier call reached the class.
- **`unscreened`** holds while an earlier answer is marked as not checked (only a detector marks answers).
- **A label counts from the configuration that has it.** Adding a label today says nothing about answers from yesterday, or from a copy still running the old configuration.

## Start in watch mode

Leave out `config.enforce`. MCPack then runs the same session code and blocks nothing on risk: the evidence records `wouldBe` where enforce mode would have held or refused. Read those records for a while, then turn enforce mode on. What watch mode recorded in a session still counts after the change. See [watch mode](watch-mode.md).

## Grouping your agents

Two agents share a session when they have the same `userKey`. How a caller gets one depends on how they connect.

**Over stdio there is nothing to set up, and nothing to separate.** MCPack never asks a person resolver on stdio. Every stdio client is served as the one static principal in the configuration (`identity.static`, or what `defaultRole` gives), with its one role. Copies that share a journal must agree on it. So all stdio clients of a deployment are one person with one session: two desktop clients on one machine are grouped already. Giving each agent its own role, or different people their own sessions, needs HTTP with tokens.

**Over HTTP the person comes from the token:** a claim, or a person resolver. Do this:

1. **Give each agent its own identity,** so that each can have its own role.
2. **Give the agents of one job or owner one `userKey`** with a person resolver.
3. **Never give an agent an approver token or an approver role.** Approvals are for people.

A person resolver (HTTP only) turns a verified token into the person behind it. MCPack refuses a token the resolver doesn't know:

```ts
import type { PersonResolver } from '@llvs/mcpack';

const owners = new Map([
  ['agent_A', 'team-finance'],
  ['agent_B', 'team-finance'],
  ['agent_C', 'team-ops'],
]);

export const person: PersonResolver = (token) => {
  const claims = token.extra?.['claims'] as Record<string, unknown> | undefined;
  const agent = claims?.['agent_id'];
  return typeof agent === 'string' ? owners.get(agent) : undefined;
};
```

Put it in the issuer's `person: { resolver: person, version: 'owners-1' }`. [Agents with their own identity](agent-identity.md#2-agents-under-an-owner) shows the whole configuration.

**The issuer is part of the name.** `userKey` is the issuer plus the resolver's answer. Agents from two issuers are never one person.

**What grouping costs.** One agent's unchecked answer or high score counts for the whole group. So does a label: once one agent reads customer data, the others are held too. The group also shares rolling caps and limits, and one agent of the group can't approve another's hold.

## Adding a detector

A detector is a risk engine with `evaluateResponse`. It looks at each tool answer and returns scores and rule IDs. It can't block the answer it looked at. Your engine can read the scores on later calls (`ctx.session.scores`) and decide; the rulebook's conditions don't read scores.

- **What it costs:** every checked answer needs one more flush to disk before the caller gets it. If the record isn't on disk within 10 seconds, the caller gets a fixed text that says the call ran and not to repeat it (or that it is safe to repeat, for a tool with `sideEffects: 'none'`).
- **If it is slow or fails:** it has 1 second. The answer still goes through, and the person's session is marked for up to 48 hours, or until the session ends, if that is sooner. Rules with `unscreened` act on the mark, for example:

```js
// Refused while an earlier answer is unchecked.
delete_account: { needsPlan: false, denyIf: [{ id: 'after_unchecked', session: 'unscreened' }] },
```

  Without a detector no answer is ever marked, and MCPack warns at startup that such a rule can't fire for new answers.
- **Score names must be fixed words,** such as `injection`. Never build one from the answer: names are written into the evidence. So are rule IDs.
- **If it never yields** (a tight loop) it stops the gate.

## Limits

- **One gate, one session.** Two gates never share a session, whatever the person. See [What a session is](#what-a-session-is).
- **Copied data isn't recognised.** 2.0 goes by what was reached, not by what a later call says.
- **A label is coarse.** After one customer read, a harmless email waits for approval too.
- **Different persons share nothing.** Data that one person's agent passes to another person's agent isn't noticed.
- **24 quiet hours end a session.** An agent that never rests keeps one for good.
- **A clock that jumps ahead ends sessions and `unscreened` marks early,** so rules on `reached` and `unscreened` stop applying to that person until the data is read again, or another answer goes unchecked. A [clock reset](journal.md#recovering-from-a-clock-jump) doesn't bring them back: it deletes the sessions that had ended by then.
- **Two direct calls at the same moment can both run,** even when each tool's rule would refuse it once the other had run. What must be kept apart for certain needs, beside the session rule, a hold on both tools that doesn't depend on the session (above a threshold, or on a condition about its arguments). An approval of one is then checked again when it runs.
- **An approval can end because the session got worse while it waited.** The rules are checked again when it runs.
- **Answers that keep raising a kept score** can make an approval ask you to try again.
- **An operator's run again counts what its own earlier run added** (`mcpack-approve`, or the approver API's `redispatch`). If a rule on the person's session covers a class the tool itself reaches, the run is refused (`rules_changed`): settle the dead letter. The agent's next call then meets the same rule. With the rule in `hold.when` it is held and runs once approved; with `denyIf` it is refused until the session ends.
- **Labels count from the configuration that has them.**
- **One machine.** Every copy of a deployment runs on one machine ([journal](journal.md#copies-on-one-machine-only)).
