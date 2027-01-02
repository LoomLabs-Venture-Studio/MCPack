# Watch mode (v2.0)

Watch mode is what a deployment runs in when it doesn't give `config.enforce`. The gate judges every call, writes down what [enforce mode](enforce-mode.md) would have done, and then forwards it. It blocks on identity, role and malformed input, and on nothing else.

> **A same-user agent can bypass any gate.** When the agent and the gate run as one operating-system user, the agent can read the gate's key file and journal, change its configuration, or start the upstream itself. Watch mode doesn't pretend otherwise, and no mode does for a same-user run. **Watch is a record, not a block.** It is for learning what a rulebook would do before you turn it on, for laptops, tests and the [example](walkthrough.md), and for a deployment that isn't ready for the [separate-user layout](enforce-mode.md). It doesn't defend against the agent it serves.

> **Status.** v2.0 is in progress and not on npm yet (`npm install @llvs/mcpack` installs 1.1.x).

## What watch needs

Watch admits what enforce admits, so one configuration runs in either mode (give `config.enforce`, or don't). A deployment with a rulebook or a risk engine needs `journal.dir`, `keys` and a sealed [manifest](manifest.md) in both modes, with a complete rulebook (every tool needs an entry), so the watch trail is durable. A deployment with roles only blocks the same in both modes (identity and roles); what differs is what it forwards ([below](#what-a-watch-call-forwards)).

The static principal is never run over HTTP, in any mode: HTTP callers present verified tokens.

## What still blocks

A watch copy runs the same stages as enforce mode, in the same order, and the first stage that would refuse decides. What enforce refuses on risk, watch records and forwards.

| Stage | Enforce | Watch |
|---|---|---|
| A closing copy (`gate.closing`) or a superseded one | Refused | **Refused**, the same answer |
| 1 Raw scan, identity, transport limits (byte limit, `Host`, `Origin`, batch) | Refused | **Refused** |
| 2 Role visibility | `Unknown tool` | **The same** |
| 3 A `hold_id` check-back | Answered | **The same**: read-only, nothing runs. A watch copy makes no holds |
| 4 `forbiddenFor` | Refused | **Refused** (a role rule) |
| 5 The always-on argument checks (`args.not_object`, `args.forbidden_key`, `args.too_deep`, `args.not_finite`, `args.wrong_type`, and `args.unknown_key` where a schema sets `additionalProperties: false`) | Refused | **Refused**, always before the strict parse, so nothing malformed is forwarded |
| 5 The strict parse of a rulebook tool's arguments, `target.*`, `measure.*` | Refused | Forwarded, `wouldBe` deny, stage `arguments`; stages 6 and 7 skipped |
| 6 The clock alarm | Refused | Forwarded, `wouldBe` deny, `clock` |
| 6 Plan checks | Refused, with the plan hint | Forwarded, `wouldBe` deny, `plan` |
| 6 or 9 Rolling caps | Refused | Judged on this call alone, `wouldBe` deny, `rolling_cap` |
| 7 The rule engine, then the configured engine | `deny` refuses; `hold` goes to stage 8 | Forwarded, `wouldBe` deny or hold, `rules` or `engine`: the strictest outcome (deny over hold) |
| 8 Hold admission | Held, or refused | **Not run**: nothing is held. The checks that need no stored state give `wouldBe` deny, `hold` (`hold.no_approver`, `hold.approvers_incompatible`, `hold.too_many_rules`, `hold.request_too_large`, `hold.facts_unshowable`, `record_too_large`); otherwise `wouldBe` hold |
| 9 Reservation, then dispatch | Reserved | **Not run**: no reservation, operation ID, idempotency key or reconcile, and none of MCPack's `_meta` keys. An `authorized` record is durable before dispatch, a `completed` record after |
| The record | `record_too_large` refuses | `wouldBe` deny, `record`, when enforce's `authorized` record couldn't be fitted; the watch record is fitted and the call forwarded |
| D9 (evidence can't be written) | Refused | **Refused**, the same answer |

**D9 refuses in watch too.** When evidence can't be recorded (the buffer at its limit, low disk, a journal failure), a call that would be forwarded gets the generic refusal under the cause's rule. Nothing is dispatched unrecorded. See [evidence](evidence.md#the-buffer-and-when-evidence-cant-be-written-d9).

An engine sees `mode: 'watch'` in its `CallContext`: one that branches on the mode makes the prediction its own.

## What a watch call forwards

- **Arguments as sent**, in the order sent, with the reserved arguments (`plan_handle`, `hold_id`) removed. Enforce mode forwards the canonical form.
- **A request that omits `arguments`** is forwarded without them by wrap and proxy mode. A build-mode handler still receives `{}`, and so does your own tool in proxy mode.
- **A strict-parse failure** is forwarded as sent and recorded: its `authorized` record has `wouldBe: { outcome: 'deny', stage: 'arguments' }` and the failed rule (`args.<reason>`, `target.<reason>`, `measure.missing` or `measure.invalid`).
- **No handler timeout:** watch forwards as a gate-off run does, so a superseded watch copy exits only when its calls settle.
- **`_meta`:** [below](#_meta-in-watch).

## `wouldBe` and `cumulativeSkipped`

Two optional fields on a caller record ([contracts](contracts.md#910-watch-mode-wouldbe-and-cumulativeskipped-public-stable)), only in watch mode, on a call's `authorized` record and on the `plan` record of an approved `declare_intent`:

- **`wouldBe`** is `{ outcome: 'deny' | 'hold', stage }`: what enforce mode would have done. It is absent when enforce would have allowed the call. The `stage` is a name, not a number. For calls: `arguments`, `clock`, `plan`, `rolling_cap`, `rules`, `engine`, `hold`, `record`. For `declare_intent`: `plan_targets`, `plan_caps`, `plan_engine`. The set is open: ignore a stage you don't know.
- **`cumulativeSkipped`** names the enforce checks this decision evaluated for this call or plan **alone**, because watch charges no quota and simulates no admission: `approval_window`, `plan_usage`, `rolling_cap`, `plan_admission`. Sorted, absent when none applied. An open set.

A real record from `npm run example:e2e`, a 25,000-cent refund over the rulebook's 10,000-cent threshold, forwarded and delivered once (hashes and times left out):

```json
{"phase":"authorized","outcome":"allow","tool":"counting.issue_refund","role":"agent","upstream":"counting","rulesFired":["hold.threshold"],"facts":{"cumulative":25000,"effect":"refund","measure":25000,"target":"inv_1002","unit":"cents"},"wouldBe":{"outcome":"hold","stage":"rules"},"cumulativeSkipped":["approval_window","plan_usage"],"meta":{"received":["baggage","e2e-agent/note","mcpack/execution-id","mcpack/idempotency-key","traceparent","tracestate"],"dropped":2,"wouldDrop":["baggage","e2e-agent/note"]}}
```

- **One decision record per call**, then its `completed` record: `outcome: 'allow'` says what happened, `wouldBe` says what enforce would have done. There is no second record and no `watch.*` rule ID.
- **`rulesFired`** holds what enforce would record. The verdict is in `wouldBe` even if a list is cut at 16 rules (`cut: ['rulesFired']`).
- **The strictest outcome wins:** a rule-engine `hold` and a configured engine's `deny` give `{ outcome: 'deny', stage: 'engine' }`.
- **An absent `wouldBe` is never a tested cumulative pass.** `cumulativeSkipped` says which parts weren't evaluated.

### What isn't predicted

- **Cumulative quotas.** Watch charges nothing in 2.0: no usage window, rolling cap, plan counter or operation record is read for a decision or changed. Every cumulative check is evaluated as if the stored usage were zero, so one call can still trip a check on its own:

  | Check | Enforce | Watch | `cumulativeSkipped` |
  |---|---|---|---|
  | `approvalThreshold` 0 (always hold) | hold | `wouldBe` hold | none |
  | `approvalThreshold` above 0 | the measure plus the window's usage over the threshold | the measure alone over the threshold | `approval_window` |
  | Rolling caps for the tool and role | the measure plus the window's usage over the cap | the measure alone over the cap | `rolling_cap` |
  | A plan's limits | the plan's `used` plus this call | this call alone | `plan_usage` |

  An engine in watch sees `usedInWindow` 0, each `target[].usedInWindow` 0 and `plan.used` zeros. It gets no `remaining`: 2.0 sets `CallContext.remaining` in neither mode ([contracts](contracts.md#910-watch-mode-wouldbe-and-cumulativeskipped-public-stable)). So a watch trail under-reports what enforce would hold or deny once usage builds up. A refusal a cap would make on the tenth call of a day isn't predicted.
- **Plan admission.** Watch's admission limits (`plan.rate_limit`, `plan.open_limit` and the rest) bound what watch stores. They don't predict enforce's, and `cumulativeSkipped: ['plan_admission']` on every watch `plan` record says so.
- **Hold admission's limits and the hold store.** Such a call is `wouldBe` hold.
- **A strict-parse failure's later stages.** Stages 6 and 7 are skipped for it: no strictly validated arguments to give an engine.

## Plans in watch

`declare_intent` in a watch copy creates the plan as enforce would, except that what enforce would hold or deny on risk is approved with `wouldBe` on its `plan` record: `plan_targets` (deny), `plan_caps` (hold) or `plan_engine` (deny or hold, an engine deny overriding a caps hold). No plan hold is made and no approver is asked. Every tool's refusing checks (visibility, `forbiddenFor`, measures, targets) still run first and still refuse. A watch plan is admitted over watch's own records, where it weighs 1 and holds nothing.

A watch call naming a would-be held plan gets `plan.pending`, and one naming a would-be denied plan gets `plan.unknown`: the call is forwarded with `wouldBe` deny, `plan`. **An enforce copy refuses every plan a watch copy approved** (`plan.watch_only`, hint `expired`): the agent declares again.

**A watch call's records name its plan.** Its `authorized` and `completed` records carry the `planId` of the plan the call presented and would have used, a watch plan enforce would have approved or an enforce plan, as an enforce copy's records do for the same call. The rule is enforce's: the plan the plan checks found usable, once the rolling caps have room. So a call enforce would hold or deny at a later stage names the plan, and a call with no usable plan, or one a rolling cap would refuse, has `planId: null`.

## `_meta` in watch

In watch the upstream receives the caller's `_meta` **as sent**, values included: every key MCPack doesn't always strip, in the order sent. **That includes credentials.** Don't put a secret in `_meta` expecting watch to strip it, and rehearse with separate accounts and credentials. A request's bare `www_authenticate`, `x/WWW-Authenticate` or `x/www_authenticate/` key is forwarded too: the host-action rule applies to *results* going back to the client, not to requests. In both modes a result's `_meta` loses a key whose last non-empty `/`-separated segment, lowercased, is `www_authenticate` or `www-authenticate`, so trailing slashes (`x/www_authenticate/`) don't keep one ([contracts](contracts.md#45-the-callers-_meta-public-stable), "What a result's `_meta` loses"). In enforce mode only a valid `traceparent` and `tracestate` and the keys the tool's rule allow-lists pass.

Judged once per key, in order; the first rule that applies decides:

| Rule | Watch | Enforce |
|---|---|---|
| Past the first 32 keys; a name that isn't 1 to 64 bytes of ASCII `[A-Za-z0-9._/-]`; a value MCPack can't put in canonical JSON (a number that parsed to an infinity) | Dropped | Dropped |
| MCPack's family (`mcpack/…`, `io.mcpack/…`, `mcpack.dev/…`, any case) | Stripped | Stripped |
| MCP-reserved (a label of the prefix is `mcp` or `modelcontextprotocol`: `io.modelcontextprotocol/*`, `mcp/*`) | Stripped | Stripped |
| `progressToken` | Relayed ([below](#progress)), never forwarded as sent | The same |
| `traceparent` | Forwarded as sent; `wouldDrop` when invalid | Forwarded when valid, else dropped |
| `tracestate` | Forwarded as sent; `wouldDrop` when enforce would drop it | Forwarded when valid, else dropped |
| `baggage` | Forwarded; `wouldDrop` | **Dropped**, always |
| Any other key | Forwarded; `wouldDrop` when enforce would drop it | Forwarded only when the tool's rule lists it in `meta` and the value passes |
| `tracestate` without a forwarded `traceparent`; keys past 8 KiB of forwarded canonical JSON | Dropped | Dropped |

A held call forwards nothing, and a run on approval sends only `mcpack/idempotency-key` and `mcpack/execution-id`. No `_meta` key changes a decision: a key that changes what a tool does belongs in its arguments.

### The per-tool allow-list

In enforce mode a tool's rulebook entry lists the extension keys its upstream may receive and each value's format (in watch, the list only decides what is recorded as `wouldDrop`). At most 16 entries a tool:

```json
"lookup_invoice": {
  "needsPlan": false,
  "meta": [
    { "key": "example.com/region", "type": "string", "chars": "a-z0-9-", "maxBytes": 32 },
    { "key": "example.com/priority", "type": "integer", "minimum": 0, "maximum": 9 }
  ]
}
```

`type` is `string`, `integer`, `number` or `boolean`; `chars` (a string's allowed characters as ASCII characters and ranges, default printable ASCII) and `maxBytes` (1 to 1,024, default 256) are for strings; `minimum` and `maximum` for numbers. A value that fails its format is dropped and the call goes on. It's checked in one pass, never with a regular expression. The list is sealed with the rulebook, so it is in the policy hash; a rulebook without `meta` hashes as before. A malformed list stops startup, naming the tool and the key. **The list refuses `progressToken`, `traceparent`, `tracestate` and `baggage` in any letter case**, and any key MCPack always strips.

The values in the record: the `meta` field is under the evidence profile (absent under `minimal`; names and counts under `facts`; `values` and `redacted` under `raw`, in [evidence](evidence.md)).

### Progress

A live call, direct or through `call_tool`, whose request carries a `progressToken` (a string of 1 to 256 UTF-8 bytes, or a safe integer) has its progress passed to the caller under the caller's own token, in either mode. Wrap and proxy mode ask the upstream for progress under the inner client's own token, so the caller's never reaches it. Build mode's handler, and your own tool's in proxy mode, calls `ctx.reportProgress(progress, total?)`, and `ctx.meta` holds the forwarded keys. Only the numbers go on: the upstream's `message` is dropped, and so is a notification's own `_meta`.

Per notification, `progress` and `total` are finite and at least 0, and `progress` increases. Per call: 10 a second (a burst of 10), 1,000 in all, 32 sends outstanding. Per principal in a copy: 16 calls relaying at once and 50 notifications a second. One active token per stdio connection. A call over a limit isn't relayed, and its token is counted as dropped. A held call, a check-back, a refusal, a run on approval and a re-dispatch relay nothing, and nothing is relayed after the call settles. A shared upstream sees every inner token on its connection. Each server has its own connection, so it can't send progress for another's call.

**Known limit: progress written in the same read as the result.** In wrap and proxy mode the SDK client MCPack talks to the upstream can drop a progress notification that reaches it in the same read as its request's result (an upstream that writes its last reports and the result in one flush). SDK 2.4.0 and 2.5.0 drop all of them, 2.6.0 none; MCPack relays exactly what the client delivers and adds no loss of its own. The call's result is unaffected. Use SDK 2.6.0 or later, and don't depend on the last report arriving.

## What "byte-identical to a gate-off run" covers

For a request a watch copy forwards, the upstream receives what it would have received from the same client with the gate off, compared as the example's counting upstream records it:

- **`params.name`:** equal.
- **`params.arguments`:** `JSON.stringify` equal, key order and absence included, when the request carries no reserved argument (`plan_handle`, `hold_id`), which the gate removes.
- **`params._meta`:** equal after removing, on both sides, `progressToken`, the keys the table above drops or strips (the family, the reserved prefixes, an invalid name, a value that isn't canonical, past 32 keys), the trace dependency and 8 KiB drops, and the SDK's own per-request envelope keys.
- **Not covered:** the JSON-RPC `id`, whitespace and the wire's escape spelling, the transport's framing, and anything the upstream's SDK adds.

`test/watch-bytes.test.ts` and `test/watch-seeded.test.ts` check this.

## Approvals, duties and the clock

- **A watch copy approves nothing.** (So `config.developerApprover` has nothing to approve in 2.0: it is inert, kept for 2.1's same-user work.) With neither `identity.verifier` and `identity.resources.approver` nor `developerApprover`, `createApproverListener()` rejects, as in enforce mode. Otherwise it resolves a listener that never binds (`active` stays `false`, no socket or directory), logging once `MCPack: watch mode: the approver listener doesn't listen; a watch copy approves nothing.` `listener.whenActive()` **rejects at once** with `MCPack: this deployment runs in watch mode (config.enforce isn't given), so its approver listener never listens.` `handle.approvals` `decide` and `act` answer `{ ok: false, reason: 'watch_mode' }`, and the approver API answers HTTP 409 `{"ok":false,"reason":"watch_mode"}`. Reads answer as in enforce. The developer approver therefore approves nothing in watch.
- **Duties.** `drain`, `compaction`, `sweep` and `events` run as in enforce: the trail must reach the sink, the journal still grows, plans expire, and holds an earlier enforce generation left still expire and have their events delivered. Dead letters wait for an operator, and a watch copy refuses their actions (`watch_mode`): settle them before switching.
- **The clock alarm** is raised, cleared, recorded and logged as in enforce. A call enforce would refuse `clock.unavailable` is forwarded with `wouldBe` deny `clock`, and counts in neither `metrics().clock.refusals` nor `decisions.refusedClock`.
- **Over a journal an enforce generation used,** usage windows, rolling caps and plan counters are neither read for watch's decisions nor changed, and expire with their windows.

## The report in watch

A gated deployment (a rulebook, a manifest or a risk engine) runs the separate-user check at every start, as a report, and logs one line to stderr (never stdout). Here from a run on a development machine (the home directory's name is changed):

```
MCPack: watch mode (config.enforce isn't given): this copy records what enforce mode would do and blocks nothing on risk. The separate-OS-user check as enforce mode would run it: root pass; privileges fail (the gate's user is in group "sudo"); ancestor_user fail (process 2641521 ("node"), an ancestor, runs as the gate's user 1000; start the gate through the launcher, which must exec Node); owner fail (/home/dev belongs to user 1000); mode fail (/tmp is writable by group or others); secrets fail (the key file /home/dev/gate/keys.json is on a disk in plain text: keep it only in memory, or give config.keys a KeyProvider); launcher fail (config.enforce isn't given); upstream fail (config.enforce.upstreamCode isn't given; a proxy deployment needs it in enforce mode); sudo unreadable (config.enforce.declaration covers it); wsl fail (this is WSL, and config.enforce.declaration.windowsSideTrusted isn't true); developer_approver pass; declaration fail (config.enforce isn't given). Tamper alarm: local (not off-machine). See docs/enforce-mode.md.
```

It says why enforce isn't available. `launcher` and `declaration` fail in every watch report, since they need `config.enforce`. The same report is in `handle.metrics().copy.enforcement` (`{ checked: true, failed: [...] }`), in the journal's `writer` record, and in `mcpack journal verify`:

```
writer: writer 1, generation 1, mode watch, failed privileges ancestor_user owner mode launcher upstream wsl declaration
```

A deployment the check doesn't run for (no `config.enforce`, no rulebook, manifest or risk engine) logs no mode line; its `copy.enforcement` is `{ checked: false, failed: [] }`.

- **Cost.** The check walks the trusted and private sets at every start, in watch too: about 40 ms on a small tree, up to about a second at 100,000 entries, mostly `node_modules`.
- **A journal under `/tmp` fails `mode`** (a world-writable component, sticky `/tmp` included). In watch that is only reported; in enforce it refuses the start. Put `journal.dir` outside `/tmp` (see [the journal](journal.md#the-directory)).

## Metrics

`metrics().copy.mode` is `'watch'` here (`'enforce'` with `config.enforce`). `decisions.wouldDeny` and `decisions.wouldHold` count forwarded calls enforce would have denied or held, and `plans.wouldDeny` and `plans.wouldHold` approved plans, since this copy started; they're also counted in `allowed` and `approved`. `decisions.held` and `plans.held` stay 0 in watch, and all four are 0 in an enforce copy. In analytics a forwarded call is a `call` event, whatever `wouldBe` says; refusals are `denial` events.

## Moving to enforce

Give `config.enforce` and raise the manifest's generation, as [enforce mode](enforce-mode.md#moving-from-watch-to-enforce) says. Stop the watch copies first. A watch rehearsal forwards every call, so don't run one beside an enforce deployment of the same upstream, and use separate accounts and credentials for it.

## Not in this release

- Charging quotas in watch: a watch call charges nothing.
- Predicting plan admission or hold admission's stored limits.
- Changing or blocking a tool's response. A risk engine of your own can [score and mark an answer](contracts.md#35-the-response-hook-public-stable); watch mode and enforce mode decide on the request ([limits](limits.md#what-the-gate-doesnt-cover)).
- A guard against a same-user agent. See the top of this page.
