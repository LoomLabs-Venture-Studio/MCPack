# Evidence vocabulary (v2.0)

Every caller record names the rules that decided it, in `rulesFired`, and may carry `facts`: what the gate read from the call (see [Evidence](evidence.md#what-a-record-holds)). This page lists every rule ID and every fact name MCPack itself writes, and what each one means.

> **Status.** v2.0 is in progress and not on npm yet (`npm install @llvs/mcpack` installs 1.1.x). The lists below are those of the code on `main`; they are frozen at the 2.0.0 release.

**The 2.x rule.** Rule IDs and fact names are part of the documented record format. A 2.x release may add new ones, but never renames or removes one, or changes what one means. A reader must ignore a rule ID or a fact name it doesn't know, as it ignores a field it doesn't know.

**How the lists are kept.** A test (`test/evidence-vocabulary.test.ts`) reads MCPack's source with the TypeScript compiler, follows every string to where it goes, and collects each one that reaches `rulesFired` or `facts`. It fails if this page misses one, or lists one the code no longer writes. At the 2.0.0 release, the lists are written once to `test/fixtures/evidence-vocabulary-2.0.0.json` and never edited; each later release adds its own file. The test fails if the code or this page loses an entry of any of them. The release can't happen without the 2.0.0 file: until it exists, the test requires a version below 2.0.0.

**Not in this catalogue.**

- **Your deployment's own rule IDs.** A rulebook's condition IDs fire as rule IDs, and so do the IDs a configured risk engine returns. They are your text, not MCPack's. Neither may use a [reserved prefix or ID](#reserved-prefixes-and-ids): the rulebook is refused at startup, and the engine's output is treated as an engine error (`engine.error`).
- **The conformance suite's sample records.** `sampleEvidenceRecords` (in `@llvs/mcpack/conformance`) builds records with the rule IDs `sample.deny` and `sample.hold` and the facts `amount` and `currency`, for testing a sink (`checkEvidenceSink`). MCPack never writes them in a deployment.

**Reading `rulesFired`.** A record names its main rule first, then the rules behind it. A run refused on approval, for example, carries the reason (`hold.rules_changed`) and then the rule that decided it (`rules.forbidden`). A record carries at most 16 rule IDs, of at most 64 bytes each.

## Rule IDs

Each table gives a family's IDs, the record phases that carry them, and what each means. A word in brackets is the record's `outcome`, where the phase alone doesn't tell it. "With `x`" means the record also names `x`. "A run on approval" is MCPack running a held call after an approver approved it, or after an operator ran a dead letter again; its refusals are final, on a `completed` record (first run) or a `dead_letter` record (run again). What is said of a build-mode handler holds for the handler of your own tool in proxy mode too.

### `raw_scan.*`: the raw-input scan

MCPack's transports scan each message's bytes before it is parsed. A refused message is answered with the JSON-RPC error `-32600`, and gets a `denied` record with `tool: null`.

| Rule ID | Records | Meaning |
|---|---|---|
| `raw_scan.duplicate_key` | `denied` | An object in the message repeats a member name, compared after unescaping. |
| `raw_scan.forbidden_key` | `denied` | The message has a `__proto__`, `constructor` or `prototype` key, at any depth. |
| `raw_scan.hook` | `denied` | Reserved for a deployment's own scan of the raw message. 2.0 offers none, so no record carries it yet. |
| `raw_scan.lone_surrogate` | `denied` | A string or a key in the message has an unpaired UTF-16 surrogate, which canonical JSON can't hold. |
| `raw_scan.too_deep` | `denied` | The message nests objects and arrays more than 64 levels deep. |

### `args.*`: the arguments

Stage 5 reads a call's arguments against the tool's input schema: strictly for a tool with a rulebook entry, and with a few checks that always apply otherwise. A refused call gets a `denied` record.

| Rule ID | Records | Meaning |
|---|---|---|
| `args.false_schema` | `denied` | A value sits where the schema is `false`, which accepts nothing. Rulebook tools only. |
| `args.forbidden_key` | `denied` | An argument key is `__proto__`, `constructor` or `prototype`. Behind MCPack's transports, the raw-input scan refuses such a message first. |
| `args.missing_required` | `denied` | A property in the schema's `required` is missing. Rulebook tools only. |
| `args.not_const` | `denied` | A value isn't the schema's `const`. Rulebook tools only. |
| `args.not_finite` | `denied` | A number isn't finite (JSON `1e400`, for example). |
| `args.not_in_enum` | `denied` | A value isn't one of the schema's `enum` values. Rulebook tools only. |
| `args.not_object` | `denied` | The arguments aren't a plain JSON object. |
| `args.out_of_range` | `denied` | A number is outside the schema's bounds (`minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`). Rulebook tools only. |
| `args.pattern` | `denied` | A string doesn't match the schema's `pattern`. Rulebook tools only. |
| `args.too_deep` | `denied` | The arguments nest more than 64 levels deep. Behind MCPack's transports, the raw-input scan refuses such a message first. |
| `args.too_long` | `denied` | A string is longer than the schema's `maxLength`. Rulebook tools only. |
| `args.unknown_key` | `denied` | A key isn't in the schema's `properties`. For a tool without a rulebook entry, only where the schema sets `additionalProperties: false`. |
| `args.unsafe_integer` | `denied` | An integer is beyond 2^53 − 1 either way. Rulebook tools only. |
| `args.wrong_type` | `denied` | A value doesn't fit the schema's `type`, no `anyOf` branch accepts it, or not exactly one `oneOf` branch does. |

### `target.*`: the target

A tool's rule can name a target: the argument that says what the call acts on, such as an account. Stage 5 reads it from the arguments; a call refused here gets a `denied` record. A plan's targets are read the same way, with their own IDs (`plan.target_pattern`, `plan.target_shape`).

| Rule ID | Records | Meaning |
|---|---|---|
| `target.empty` | `denied` | The tool's target is a list, and the list is empty. |
| `target.missing` | `denied` | The target argument, or a part of a target made of several arguments, is missing. |
| `target.no_capture` | `denied` | The target's `capture` expression doesn't match the whole value, or its group takes no part of it. |
| `target.not_array` | `denied` | The tool's target is a list, and the value isn't an array. |
| `target.not_scalar` | `denied` | The target, an element or a part isn't a string or a finite number. |
| `target.parts` | `denied` | A target made of several arguments doesn't give one value per part. |
| `target.pattern` | `denied` | The target, in canonical form, doesn't match the target's `pattern`. |
| `target.too_long` | `denied` | The target is over 4,096 bytes in canonical form, too long to match against a pattern. |
| `target.too_many` | `denied` | The tool's target is a list of more than 130 elements. |
| `target.variant` | `denied` | The target was sent in another spelling than its canonical form, and the rule doesn't forward the canonical form instead (`onVariant`). |

### `plan.*`: declared plans

`declare_intent` writes a `plan` record for each plan: allowed, held for an approver, or refused (outcome `deny`). The IDs on `denied` records are refusals of a call that names a plan, at stage 6 of the pipeline (stage 9 on a reservation).

| Rule ID | Records | Meaning |
|---|---|---|
| `plan.above_cap` | `plan` (hold) | The plan asks for more calls, a larger measure or a later expiry than the role's cap for a tool that needs a plan. It is held for an approver. |
| `plan.above_cap_limit` | `plan` (deny) | The plan would be held above its caps, but the person has used the role's allowance of above-cap requests for 24 hours (3 by default). |
| `plan.deployment_limit` | `plan` (deny) | The deployment's open plans and pending holds are at their limit (10,000 by default). |
| `plan.approvers_incompatible` | `plan` (deny) | The caps hold the plan for one set of approver roles and the risk engine holds it naming a role that isn't exactly that set, so one hold can't ask both. The engine's rule IDs are kept after this rule. |
| `plan.engine_deny` | `plan` (deny) | The risk engine denied the plan, or failed: an engine error or timeout fails closed. The engine's own rule IDs are kept after this rule. |
| `plan.expired` | `denied`; `completed`, `dead_letter` (deny) | The plan has expired. Once a compaction has dropped the plan, its handle gives `plan.unknown`. Also on a run on approval whose plan expired before it ran, and on a retried uncertain call whose plan expired. |
| `plan.expired_at_commit` | `denied` | The plan expired between the plan check and the reservation's commit. Nothing was reserved. |
| `plan.handle_not_string` | `denied` | The tool needs a plan, and the call's `plan_handle` isn't a string. |
| `plan.invalid_request` | `plan` (deny) | The `declare_intent` arguments aren't a valid plan request. |
| `plan.legacy` | `expired`, `plan` (deny); `denied` | A plan, or a plan hold, written by an earlier development build of 2.0 (a `v: 1` record or, in proxy mode, one that doesn't say which tool server it was made for) was still live at the first start of a build with this rule, so it was ended (a plan hold expired, a plan closed). A call naming such a plan the start missed is refused with this rule, and the agent declares again. |
| `plan.no_approver` | `plan` (deny) | The risk engine held the plan, but no approver role is known: the engine named none, and there is no rulebook. |
| `plan.no_cap` | `plan` (hold) | A tool in the plan needs a plan, neither the caller's role nor `'*'` has a cap for it, and the request gives `max_calls` for it. |
| `plan.no_limit` | `plan` (deny) | A tool in the plan needs a plan, neither the caller's role nor `'*'` has a cap for it, and the request gives no `max_calls` for it. Approving it would set no limit. Judged after every tool's own checks, before the engine and the admission limits. |
| `plan.no_measure` | `plan` (deny) | The plan sets `max_measure` for a tool whose rule has no measure. |
| `plan.no_measure_cap` | `plan` (hold) | The tool is measured, but its cap sets no measure limit. |
| `plan.no_target` | `plan` (deny) | The plan names targets for a tool whose rule has no target. |
| `plan.not_the_holds` | `completed`, `dead_letter` (deny) | A run on approval: the held request has no plan handle, or its handle names another plan than the hold's. With `hold.plan_expired`. |
| `plan.not_usable` | `denied` | A retry of an uncertain call found its plan gone, not approved, under another rulebook, without the tool, or replaced. Nothing ran again. |
| `plan.open_limit` | `plan` (deny) | The person already has the most open plans allowed (32 by default). |
| `plan.other_principal_or_closed` | `denied`; `completed`, `dead_letter` (deny) | The handle names another caller's plan, or a closed one that hasn't expired: its plan hold was denied, a key switch closed it, or it had expired by a clock that ran ahead and was reset since. |
| `plan.over_cap_limit` | `denied`; `completed`, `dead_letter` (deny) | The call would go over a plan limit the agent didn't ask for: one taken from the role's cap, or a default. The caller gets the generic refusal, so the cap stays secret. |
| `plan.over_limits` | `denied`; `completed`, `dead_letter` (deny) | The call would go over the calls or the measure the agent asked for in its plan. |
| `plan.pending` | `denied` | The plan is still waiting for approval. |
| `plan.pending_hold_limit` | `plan` (deny) | The plan would be held, but the person's pending holds are at their limit (plan and call holds together; 32 by default). |
| `plan.policy_changed` | `denied`; `completed`, `dead_letter` (deny) | The rulebook changed since the plan was declared. On a run on approval: since the call was held, with or without a plan; with `hold.policy_changed`. |
| `plan.rate_limit` | `plan` (deny) | The person's creation rate is used up: 60 a minute with bursts of 20 by default, shared by plans and call holds. |
| `plan.required` | `denied` | The tool needs a plan, and the call has no `plan_handle`. |
| `plan.seal_limit` | `plan` (deny) | Sealing the held plan's request failed: the request key's seal budget is used up, or the store failed. |
| `plan.sensitive_without_targets` | `plan` (deny) | The plan includes a tool whose target is marked sensitive, without naming targets for it. |
| `plan.store_contention` | `plan` (deny) | The gate was too busy to create the plan; no limit refused it. Other writes came first 256 times, it took more than 10 seconds, or too many requests for plans and holds waited in this copy: 256 of one person, or 2,048 in all. |
| `plan.store_refused` | `plan` (deny) | The store refused the batch that creates the plan. This record is written as best it can be. |
| `plan.target_not_in_plan` | `denied` | The call's target, or one of its elements, isn't among the plan's targets for the tool. |
| `plan.target_pattern` | `plan` (deny) | A target in the plan doesn't fit the tool's target rule: its pattern, its parts or its length, or it isn't a scalar. |
| `plan.target_shape` | `plan` (deny) | A target in the plan is a list where the tool takes one value, or the other way round. |
| `plan.tool_forbidden` | `plan` (deny) | The rulebook forbids a tool in the plan for the caller's role. |
| `plan.tool_not_in_plan` | `denied` | The called tool isn't in the plan. |
| `plan.tool_not_visible` | `plan` (deny) | The plan names a tool the caller's role can't see, or one MCPack doesn't serve. |
| `plan.unknown` | `denied`; `completed`, `dead_letter` (deny) | No plan has this handle: it was never given out, or its plan ended and a compaction dropped it. |
| `plan.unused_burst` | `plan` (allow) | An alert, in the same batch as the declare's own record: the person had let the burst count of approved plans expire unused (10 in an hour by default). The declare goes on, and the count starts again. |
| `plan.upstream_changed` | `expired`, `plan` (deny); `denied` | The same as `hold.upstream_changed`, for a plan hold or a plan. A call naming such a plan is refused, and the agent declares again. |
| `plan.watch_only` | `denied`; `completed`, `dead_letter` (deny) | An enforcing deployment found a plan that a watch copy approved, which no person did. The plan is refused as an expired one and nothing runs: the agent declares again. Also on a run on approval and on a retried uncertain call. |

### `hold.*`: held calls

A call the rules hold gets a `held` record; a call that would be held but can't be gets a `denied` record instead. When the hold is approved, MCPack runs the call, at most once; that run's records carry the IDs below. `hold.completed`, `hold.expired` and `hold.uncertain` are also the names of [hold events](approvals.md#hold-events), which have their own meaning.

| Rule ID | Records | Meaning |
|---|---|---|
| `hold.after_settled_done` | `completed` | A run's result arrived after an operator had settled that execution as done. Nothing changes. |
| `hold.after_settled_not_done` | `completed` | An error, or no success, arrived after an operator had settled that execution as not done. Nothing changes. A success is `settlement.contradicted` instead. |
| `hold.after_uncertain` | `uncertain` | A tool error arrived for an execution already uncertain (its handler timed out, or its copy died). The error is kept for the operator; nothing else changes. With `hold.uncertain` and `hold.tool_error`. |
| `hold.approvers_incompatible` | `denied` | Two engines would hold the call for different approver roles; MCPack 2.0 asks one. The record names this rule first, then every engine's hits in firing order. |
| `hold.caller_inactive` | `completed`, `dead_letter` (deny) | A run on approval was refused: the caller-status hook says the caller is no longer active. With `caller.inactive`. |
| `hold.check_back` | `denied` | The agent called with `hold_id` to check on a held call. Nothing ran, also when the stored result was returned. |
| `hold.completed` | `completed` | A run on approval returned a result that isn't an error. |
| `hold.copy_died` | `uncertain` | A run was still running past its deadline (its handler timeout plus 5 s): the copy running it died. It becomes a dead letter. With `hold.uncertain`. |
| `hold.deployment_limit` | `denied` | The call would be held, but the deployment's live holds and plans are at their limit (10,000 by default). |
| `hold.earlier_execution` | `completed`, `uncertain` | With a late result: the execution that answered isn't the hold's latest, because an operator ran the hold again since. A run that was never sent doesn't count as the latest. |
| `hold.expired` | `expired` | A pending hold passed its expiry undecided. Its stored request is deleted. |
| `hold.facts_unshowable` | `denied` | The call would be held, but its target can't be read, or its facts are over 1 KiB, so an approver couldn't see them. |
| `hold.failed` | `completed` | A run on approval of a tool without side effects (`sideEffects: 'none'`) returned an error, or didn't answer in time. Or a run on approval was never sent, whatever the tool's side effects; with `call.not_sent`, and with `journal.durable_timeout` when its approval reached the disk too late. Its usage is released; there is no dead letter for that run. |
| `hold.handler_timeout` | `uncertain` | A run on approval didn't answer within its handler timeout. It becomes a dead letter. With `hold.uncertain`. |
| `hold.legacy` | `expired` | A call hold written by an earlier development build of 2.0 was still pending or approved at the first start of a build with this rule, so it was expired: MCPack can't tell how many engines held it (a `v: 1` record) or, in proxy mode, which tool server it was made for. Its stored request is deleted. A hold already running or uncertain is left to settle. |
| `hold.lost_reply` | `uncertain` | A run on approval failed without an answer: in wrap and proxy mode, the connection to the tool was lost mid-call. It becomes a dead letter. With `hold.uncertain`. A build-mode handler that throws gives a tool error instead (`hold.tool_error`), unless what it throws is the gate's own abort reason: that is no answer. |
| `hold.no_approver` | `denied` | The call would be held, but neither the engine nor the tool's rule names an approver role. |
| `hold.over_limits` | `completed`, `dead_letter` (deny) | A run on approval was refused: the plan's limits are spent, or a rolling cap has no room. With the rule that decided it. |
| `hold.pending_hold_limit` | `denied` | The call would be held, but the person's pending holds are at their limit (32 by default). |
| `hold.plan_expired` | `completed`, `dead_letter` (deny) | A run on approval was refused: the hold's plan is gone, closed, expired or not the hold's. With the plan check's rule. |
| `hold.policy_changed` | `completed`, `dead_letter` (deny) | A run on approval was refused: the rulebook changed since the call was held. With `plan.policy_changed`. |
| `hold.rate_limit` | `denied` | The call would be held, but the person's creation rate is used up. |
| `hold.request_too_large` | `denied` | The call would be held, but its tool name and arguments are over 8 KiB in canonical form, or its principal is over 2,048 bytes of JSON. The record's facts are `{"hold.request_too_large": true}`. |
| `hold.request_unreadable` | `completed`, `dead_letter` (deny) | A run on approval was refused: the sealed request is gone, doesn't open, or doesn't match the hold. It is its own rule, so the record names it once. |
| `hold.rules_changed` | `completed`, `dead_letter` (deny) | A run on approval was refused: the rules no longer allow the call exactly as approved. With the rule that decided it (`rules.forbidden`, `rules.deny`, `rules.other_hold`, or a usage refusal). |
| `hold.run` | `authorized` | A run on approval may go ahead. The record names the hold, carries the approval, and is on the disk before the tool sees the call. |
| `hold.seal_limit` | `denied` | The call would be held, but the request key's seal budget can't supply the seals a hold needs. |
| `hold.store_contention` | `denied` | The gate was too busy to create the hold; no limit refused it. The bounds are those of `plan.store_contention`. |
| `hold.store_refused` | `denied` | The store refused to create the hold, or taking seals failed. |
| `hold.switch` | `uncertain` | A run on approval was still running when a content-key or hash-method switch closed what the old setting made. A switch runs at a start, with every other copy stopped, so the copy running it had stopped. It becomes a dead letter. With `hold.uncertain`. |
| `hold.threshold` | `held` | The rulebook holds the call: its measure plus the person's usage in the window is over the tool's `approvalThreshold` (0 holds every call). |
| `hold.too_many_rules` | `denied` | The call would be held, but more than 16 distinct rules fired for the hold, counted on the engine's full list before its own cap of 16. The record names this rule first, then the hits the engine kept (cut to 16, with `cut: ["rulesFired"]`). |
| `hold.tool_error` | `uncertain`, `completed` | A run on approval of a tool with side effects returned an error: an error result, a build-mode handler's own throw, or a JSON-RPC error from the wrapped server or upstream. The error is kept for the operator, and the run becomes a dead letter. |
| `hold.tool_not_available` | `completed`, `dead_letter` (deny) | A run on approval was refused: under the current role mapping, the caller's role no longer sees the tool, or the gate no longer serves it. With `role.not_visible`. |
| `hold.uncertain` | `uncertain`, `completed` | A run on approval's outcome is unknown, and it becomes a dead letter. With its cause: `hold.handler_timeout`, `hold.lost_reply`, `hold.copy_died`, `hold.switch` or `hold.tool_error`. On a `completed` record: a tool error after an operator's settlement. |
| `hold.upstream_changed` | `expired`; `completed`, `dead_letter` (deny) | A held call was still waiting when MCPack started with another `id`, address or credential for its tool server, or for one that its plan names (for a stdio upstream: another command, argument, variable or secret), or without the tool of your own that it names, so it was ended; the agent asks again. On a run on approval or a run-again: refused for the same reason. The record doesn't say what changed. |

### `approval.*`: approvers' decisions

Each decision an approver makes on a hold is an `approval` record, and so is each decision MCPack refuses. A refused decision changes nothing, and is recorded only when the approver is a usable principal. A record about a hold MCPack doesn't know has `tool: ''`.

| Rule ID | Records | Meaning |
|---|---|---|
| `approval.already_decided` | `approval` | The hold is no longer pending, or this approver's role already decided this plan hold. |
| `approval.approved` | `approval` | An approver approved the hold. For a call hold, it is written in the batch that starts the run (or before the run's refusal); for a plan hold, when the last required role approves. |
| `approval.approved_partly` | `approval` | One required role approved a plan hold; others haven't yet. The hold stays pending. |
| `approval.attestation_invalid` | `approval` | The decision's attestation isn't base64url. |
| `approval.attestation_too_large` | `approval` | The decision's attestation is over 4 KiB. |
| `approval.clock_unavailable` | `approval` | The clock alarm is on. The hold wasn't read, and stays pending. |
| `approval.denied` | `approval` | An approver denied the hold. Nothing runs; a plan hold's plan is closed. |
| `approval.engine_unavailable` | `approval`, `dead_letter` | Checking the call again before its run, the rulebook's engine or the risk engine failed. The hold stays as it was. |
| `approval.expired` | `approval` | The decision came after the hold's expiry. The same batch expires the hold (`hold.expired`). |
| `approval.identity_ambiguous` | `approval` | The approval may be a self-approval that can't be ruled out: the issuers differ and a delegation hop matches, or the hold's identity digests are under a key no longer loaded. |
| `approval.not_verified` | `approval` | The approver isn't verified. |
| `approval.plan_gone` | `approval` | The last required role approved a plan hold whose plan is gone or no longer pending. The plan hold expires in the same batch. |
| `approval.request_key_unavailable` | `approval`, `dead_letter` | The held request is sealed under a request key this copy doesn't have. The hold stays as it was. |
| `approval.role` | `approval` | The approver's role may not decide this hold. |
| `approval.self_approval` | `approval` | The approver is the caller: they share a person key, a subject, a delegation hop or an OAuth client. A person may still deny their own call. |
| `approval.stale_statement` | `approval` | The decision's `statementDigest` isn't the hold's. |
| `approval.tenant` | `approval` | The approver's tenant is missing, or isn't the caller's. |
| `approval.unknown_hold` | `approval` | No hold has this ID, or it is past its tombstone. |

### `dead_letter.*`: operators' actions

A run whose outcome is unknown is a dead letter, which only an operator settles or runs again. Each action, and each action MCPack refuses, is a `dead_letter` record. On `approval` and `dead_letter` records, `outcome` `allow` means the decision or action was taken, and `deny` means a denial or a refusal; `dead_letter.retention_ended` is `deny`. A refused action changes nothing, and is recorded only when the operator is a usable principal.

| Rule ID | Records | Meaning |
|---|---|---|
| `dead_letter.already_decided` | `dead_letter` | The execution already finished, or was settled. |
| `dead_letter.attempt_limit` | `dead_letter` | A run-again was refused: the hold already has 8 executions. |
| `dead_letter.attestation_invalid` | `dead_letter` | The action's attestation isn't base64url. |
| `dead_letter.attestation_too_large` | `dead_letter` | The action's attestation is over 4 KiB. |
| `dead_letter.clock_unavailable` | `dead_letter` | The clock alarm is on. The hold wasn't read. |
| `dead_letter.identity_ambiguous` | `dead_letter` | The operator may be the caller, and it can't be ruled out (as `approval.identity_ambiguous`). |
| `dead_letter.not_verified` | `dead_letter` | The operator isn't verified. |
| `dead_letter.override` | `dead_letter` | With `dead_letter.settled_not_done`: settled without verified proof, by the tool's override role, with a written reason. |
| `dead_letter.override_required` | `dead_letter` | "Settle as not done" was refused: there was no verified proof, and the operator isn't the override role or gave no valid reason. |
| `dead_letter.proof_verified` | `dead_letter` | With `dead_letter.settled_not_done`: the tool's proof verifier confirmed the operator's proof. |
| `dead_letter.redispatched` | `dead_letter` | An operator ran the dead letter again. The new run's `authorized` record (`hold.run`) is in the same batch. |
| `dead_letter.request_deleted` | `dead_letter` | A run-again was refused: the held request's retention ended. |
| `dead_letter.retention_ended` | `dead_letter` | The sweep ended the dead letter's retention: its request and kept error are deleted. The hold stays uncertain and can still be settled, but not run again. |
| `dead_letter.role` | `dead_letter` | The operator's role isn't the tool's dead-letter role or override role. |
| `dead_letter.self_approval` | `dead_letter` | The operator is the caller. This applies to every action, settling included. |
| `dead_letter.settled_done` | `dead_letter` | An operator settled the execution as done. Its reservation is charged. |
| `dead_letter.settled_not_done` | `dead_letter` | An operator settled the execution as not done, with `dead_letter.proof_verified` or `dead_letter.override`. Its reservation is released. |
| `dead_letter.stale_execution` | `dead_letter` | The execution is unknown or still running; for a run-again, it isn't the hold's latest (a run that was never sent doesn't count). |
| `dead_letter.stale_statement` | `dead_letter` | The action's `statementDigest` isn't the hold's. |
| `dead_letter.tenant` | `dead_letter` | The operator's tenant is missing, or isn't the caller's. |
| `dead_letter.unknown_hold` | `dead_letter` | No dead letter has this hold ID, or it is past its tombstone. |

### `engine.*`: the risk engine

| Rule ID | Records | Meaning |
|---|---|---|
| `engine.error` | `denied` | The configured risk engine threw, or returned output that isn't well formed (a reserved rule ID included), or the built-in engine threw. The call is refused: an engine failure fails closed. On a `declare_intent`, the same failure is `plan.engine_deny`; on a run on approval, `approval.engine_unavailable`. |
| `engine.timeout` | `denied` | The risk engine didn't answer within 5 s. The call is refused. |

### `response.*`: the response hook

When the risk engine has `evaluateResponse` ([contracts §3.5](contracts.md#35-the-response-hook-public-stable)): for direct calls, and for runs on approval whose answer is stored. On a `completed` record they come after the settlement's own rule; an answer that was checked has the hook's own IDs there instead, and its scores (the 16 highest) in `scores`.

| Rule ID | Records | Meaning |
|---|---|---|
| `response.error` | `completed` | The hook threw, its output wasn't well formed, or the answer couldn't be copied. The answer is returned unchecked. |
| `response.skipped` | `completed` | Watch mode: enforce mode would have stopped the call before the risk engine, so the hook wasn't run. |
| `response.timeout` | `completed` | The hook didn't answer within 1 s. The answer is returned unchecked. |

### `evidence.*` and `journal.*`: when evidence can't be written

These are the causes of a refusal because evidence couldn't be written (decision D9; see [Evidence](evidence.md#the-buffer-and-when-evidence-cant-be-written-d9)). A call that would run or be held gets the generic refusal and doesn't run; the caller sees nothing about storage. D9 refuses in every mode, and these rules also appear on a refusal at the commit of a call's `authorized` record, when the cause began after MCPack asked (in place of `quota.store_refused`), and `journal.superseded` also when a newer generation began after the call was queued.

| Rule ID | Records | Meaning |
|---|---|---|
| `evidence.buffer_full` | `denied` | Evidence the sink hasn't acknowledged is within 1 MiB of the buffer's limit. |
| `journal.disk_low` | `denied` | The journal's filesystem has under 64 MiB free. |
| `journal.durable_timeout` | `denied`, `uncertain`, `completed` | The call's reservation didn't reach the disk within `journal.durableWaitTimeoutMs`, so the call wasn't run. Or an approver's denial of its plan was read before it was known to be on disk, and that wasn't known in time either. If the batch reaches the disk later, an `uncertain` record says its usage stays charged. On a `completed` record, with `hold.failed` and `call.not_sent`: an approval, or an operator's run again, reached the disk after its approver was told `journal_unavailable`; nothing ran, and the usage was given back. |
| `journal.failed` | `denied` | The journal failed: a write or an `fsync` to it failed. Calls are refused this way until the copy restarts. MCPack tries to write the `denied` record, but a failed journal takes no more writes, so the record is lost; the server's log line and `metrics().decisions.refusedD9` still count the refusal. |
| `journal.superseded` | `denied` | A copy of a newer configuration generation started, or a newer version of MCPack is taking the journal over, and this copy is finishing its runs in flight before it exits (see the journal: [a newer configuration](journal.md#a-newer-configuration), [a newer version](journal.md#a-newer-version-beside-an-older-one)). |

### `gate.closing`: shutting down

| Rule ID | Records | Meaning |
|---|---|---|
| `gate.closing` | `denied` | The copy is shutting down. Every call is refused before its role or tool is looked at, and the record names no tool. |

### `role.*`: the caller's role

| Rule ID | Records | Meaning |
|---|---|---|
| `role.not_visible` | `denied`; `completed`, `dead_letter` (deny) | The caller's role doesn't see the tool, and the caller is told `Unknown tool`. On a run on approval: under the current role mapping, the caller's role no longer sees it, or the gate no longer serves it; with `hold.tool_not_available`. |

### `tool.*`: the tools MCPack serves

| Rule ID | Records | Meaning |
|---|---|---|
| `tool.unknown` | `denied` | The tool isn't in the list MCPack took at startup: it doesn't exist, or was registered later. The caller is told `Unknown tool`, as for a tool the role can't see, and the record names the tool only as a keyed hash. |

### `rules.*`: the rulebook

A rulebook's own conditions fire under their own IDs, which are your text. These IDs are MCPack's.

| Rule ID | Records | Meaning |
|---|---|---|
| `rules.deny` | `completed`, `dead_letter` (deny) | A run on approval: the rules or the risk engine now deny the stored call. With `hold.rules_changed`. |
| `rules.forbidden` | `denied`; `completed`, `dead_letter` (deny) | The tool's rule forbids it for the caller's role (`forbiddenFor`). On a run on approval: the role is now forbidden; with `hold.rules_changed`. |
| `rules.no_entry` | `denied` | The rulebook has no entry for the tool, and the built-in engine refuses it. In enforce mode, startup refuses a rulebook that lacks an entry, so no record carries it yet. |
| `rules.other_hold` | `completed`, `dead_letter` (deny) | A run on approval: the rules now hold the call for other rules, from other engines or for another approver role than the approved ones (each engine is compared on its own; more than 16 rules in the holders' union, and a `v: 1` hold, which has nothing to compare, end here too). With `hold.rules_changed`. |

### `measure.*`: the measure

| Rule ID | Records | Meaning |
|---|---|---|
| `measure.invalid` | `denied` | The tool's measure argument isn't a whole number from 0 to 2^53 − 1. |
| `measure.missing` | `denied` | The tool's measure argument is missing. |

### `quota.*`: reservations and a direct call's run

Stage 9 reserves what a call uses (its plan's counts, the rolling windows and caps, an operation record) in the batch that writes its `authorized` record. The records of a direct call's run name how it ended. `quota.operation_*`, `quota.policy_changed` and `quota.reconcile` belong to a retry under MCPack's own operation ID, an internal path that no 2.0 caller reaches yet.

| Rule ID | Records | Meaning |
|---|---|---|
| `quota.completed` | `completed` | A direct call's tool answered within its handler timeout. Its usage stays charged; for an error result too, unless the tool has no side effects. |
| `quota.completed_late` | `completed` | A direct call's tool answered after its handler timeout, after the `uncertain` record. The operation is completed, and its usage stays charged. MCPack's own abort is never such an answer: wrap and proxy mode's cancellation of the request, or a build-mode handler throwing the gate's abort reason. |
| `quota.contention` | `denied` | The reservation lost to other writes 64 times in a row. Nothing was reserved. |
| `quota.failed` | `completed` (deny) | A direct call of a tool without side effects returned an error. Its usage is released. |
| `quota.failed_error` | `completed` (deny) | A direct call of a tool without side effects failed without an answer, for example because its caller cancelled it before the tool answered, or the connection to the tool was lost (wrap and proxy mode). Its usage is released. |
| `quota.failed_not_sent` | `completed` (deny) | A direct call was never sent. Its usage is released, also for a tool with side effects. With `call.not_sent`. |
| `quota.failed_timeout` | `completed` (deny) | A direct call of a tool without side effects didn't answer within its handler timeout. Its usage is released. |
| `quota.operation_exists` | `denied` | A retry: an operation is already stored under this operation ID. |
| `quota.operation_in_flight` | `denied` | A retry: the operation under this ID is still running. |
| `quota.operation_mismatch` | `denied` | A retry: the operation ID was used with another tool or other arguments. |
| `quota.operation_released` | `denied` | A retry: an operator released the operation. |
| `quota.operator_release` | `completed` (deny) | An operator released an uncertain direct call's usage. The decision ID is the call's with `.release` added, and the facts name the operator (`operatorKey`). 2.0 has no command for it yet, so no record carries it. |
| `quota.policy_changed` | `denied` | A retry: the rulebook changed since the operation was reserved. |
| `quota.queue_full` | `denied` | 256 of the person's calls were already waiting their turn on a plan or a cap they share. |
| `quota.reconcile` | `authorized` | A retry: an uncertain operation of a `retryable` tool runs again, without reserving twice. |
| `quota.reconciled` | none | A retry got the operation's stored outcome back. It is an allow that writes no record of its own. |
| `quota.reserve_failed` | `denied` | The reservation was refused without a more specific reason. |
| `quota.reserved` | `authorized` | The call's usage was reserved in the same batch as this record, which is on the disk before the tool runs. Every allowed direct call of a tool with a rulebook entry carries it. |
| `quota.rolling_cap` | `denied`; `completed`, `dead_letter` (deny) | A rolling cap of the caller's role has no room for the call's measure. On a run on approval: with `hold.over_limits`. |
| `quota.store_refused` | `denied` | The store refused the reservation, or the `authorized` record of a tool without a rulebook entry. |
| `quota.uncertain_error` | `uncertain` | A direct call of a tool with side effects failed without an answer, so it may have run. Its usage stays reserved. For example, its caller cancelled it and the tool gave no answer of its own (wrap and proxy mode, or a build-mode handler that threw the gate's abort reason), or the connection to the tool was lost (wrap and proxy mode). |
| `quota.uncertain_timeout` | `uncertain` | A direct call of a tool with side effects didn't answer within its handler timeout, so it may have run. Its usage stays reserved, and the caller is told the outcome is unknown. |

### `call.*`, `call_tool.*`, `caller.*`, `clock.*` and `settlement.*`

| Rule ID | Records | Meaning |
|---|---|---|
| `call.not_sent` | `completed`; `uncertain` | The call never left the gate: MCPack couldn't reach or verify the tool server, or couldn't open a session with it (proxy mode). On an `uncertain` record, this attempt wasn't sent but an earlier one may have been. With `journal.durable_timeout`, for any upstream: a run on approval that was never started, because its approval reached the disk too late. |
| `call_tool.shape` | `denied` | A `call_tool` call's arguments aren't a string `name` and, optionally, an object `arguments`. The record names the tool `call_tool`. |
| `caller.check_unavailable` | `approval`, `dead_letter` | A run on approval wasn't started: the caller-status hook threw, answered neither true nor false, or didn't answer in time (5 s by default). The hold stays as it was. |
| `caller.inactive` | `completed`, `dead_letter` (deny) | A run on approval was refused: the caller-status hook says the caller is no longer active. With `hold.caller_inactive`. |
| `caller.pseudonym_replaced` | `approval`, `dead_letter`, `completed`, `uncertain`, `expired` | Always the second rule, so it stays when a record's rules are cut. The record's `principalKey` is a keyed hash of the pseudonym last stored with the hold, which was made under another principal key than the active one. This happens when the principal key was changed while the hold's stored request was gone or couldn't be read, or when such a change stopped halfway and the old key was started again. The hashed pseudonym may be in no record. To find the caller, follow `holdId` to the hold's first record (`held`, or `plan` for a plan): it names the same caller, under the principal key of its time. |
| `clock.unavailable` | `denied`, `plan` (deny) | The gate's clock alarm is on: the system clock is more than 5 s behind the gate's time (see [the journal](journal.md#the-gates-clock)). A call of a tool that needs a plan, and a `declare_intent`, are refused with a text that says to try again later. |
| `settlement.contradicted` | `completed` | A success arrived after an operator settled the call as not done, so it is charged again. On a run on approval, with `hold.completed`; on a direct call, with `quota.completed_late`. |

### `record_too_large`

| Rule ID | Records | Meaning |
|---|---|---|
| `record_too_large` | `denied`, `plan` (deny), `approval`, `dead_letter` | A record the decision must write would be over 16 KiB: the call's `authorized` record (with its arguments under the `raw` profile, for example), the plan's own record (at the largest its usage can make it) or its `plan` record under the `raw` profile, or a hold's record or stored request, a plan hold's included. The call, the plan or the action is refused, and nothing changes. |

## Rule IDs built from a template

Some IDs are built from a fixed head and a value the code fixes. Each value gives one ID, listed in its family's table above.

| Template | Values | Built in |
|---|---|---|
| `raw_scan.<reason>` | `duplicate_key`, `forbidden_key`, `too_deep`, `lone_surrogate`, `hook` | the gate, from the transports' scan |
| `args.<reason>` | `false_schema`, `forbidden_key`, `missing_required`, `not_const`, `not_finite`, `not_in_enum`, `not_object`, `out_of_range`, `pattern`, `too_deep`, `too_long`, `unknown_key`, `unsafe_integer`, `wrong_type` | stage 5, from the strict argument parser |
| `target.<reason>` | `empty`, `missing`, `no_capture`, `not_array`, `not_scalar`, `parts`, `pattern`, `too_long`, `too_many` | stage 5 and the usage read, from the target reader |
| `quota.failed_<cause>` | `timeout`, `error`, `not_sent` | a direct call's failed run |
| `quota.uncertain_<cause>` | `timeout`, `error` | a direct call's uncertain run |
| `hold.<refusal>` | `request_unreadable`, `caller_inactive`, `plan_expired`, `policy_changed`, `tool_not_available`, `over_limits`, `rules_changed`, `upstream_changed` | a refused run on approval |
| `hold.<errorClass>` | `handler_timeout`, `lost_reply`, `copy_died`, `switch`, `tool_error` | an uncertain run |
| `hold.<outcome>` | `completed`, `failed`, `uncertain` | a run's result |
| `hold.<status>` | `completed`, `failed` | a run's result, recorded directly |
| `hold.after_<settlement>` | `settled_done`, `settled_not_done` | a result after an operator's settlement |
| `approval.<attestation>` | `attestation_invalid`, `attestation_too_large` | an approver's decision |
| `dead_letter.<attestation>` | `attestation_invalid`, `attestation_too_large` | an operator's action |
| `dead_letter.<stale>` | `already_decided`, `stale_execution` | an operator's action |
| `<actor>.not_verified` | `approval`, `dead_letter` | rule AR, for approvers and operators |
| `<actor>.tenant` | `approval`, `dead_letter` | rule AR |
| `<actor>.role` | `approval`, `dead_letter` | rule AR |
| `<actor>.<overlap>` | `approval`, `dead_letter` × `self_approval`, `identity_ambiguous` | rule AR |

## Reserved prefixes and IDs

An ID under one of these prefixes (the part before the first dot), or equal to one of these IDs, is MCPack's. A rulebook or a risk engine can't use one. The lists are exported as `RESERVED_RULE_PREFIXES` and `RESERVED_RULE_IDS`: check your own IDs against them. `checkRiskEngine` (from `@llvs/mcpack/conformance`) fails an engine whose output uses a reserved ID. Every rule ID on this page is under a reserved prefix, or is a reserved ID. Some prefixes have no ID yet: `call`, `mcpack`, `run`, `schema`, `session` and `watch` are kept for later releases.

| List | Entries |
|---|---|
| `RESERVED_RULE_PREFIXES` | `approval`, `args`, `call`, `call_tool`, `caller`, `clock`, `dead_letter`, `engine`, `evidence`, `gate`, `hold`, `journal`, `mcpack`, `measure`, `plan`, `quota`, `raw_scan`, `response`, `role`, `rules`, `run`, `schema`, `session`, `settlement`, `target`, `tool`, `watch` |
| `RESERVED_RULE_IDS` | `record_too_large` |

## Fact names

A caller record's `facts` are what the gate read from the call, under the evidence profile `facts` (the default) or `raw`; under `minimal`, `facts` is `null`. They are the facts an approver sees on a held call, computed from the tool's rule: a tool without a measure has no `measure`, one without a target no `target`. Each value is at most 1 KiB; a longer one becomes a `TruncatedFact` (see [Evidence](evidence.md#what-a-record-holds)). Text values are escaped for display.

| Fact name | Value | Meaning |
|---|---|---|
| `effect` | text | The tool's declared effect, from its rule. |
| `measure` | number | The call's measure, read from its arguments. |
| `unit` | text | The measure's unit. |
| `cumulative` | number | The person's usage in the rule's window, plus this call's measure. For a list of targets, the largest of their usages. |
| `target` | text | The call's target, for a tool that has one target. |
| `target.<n>` | text | For a tool whose target is a list: its element `n`, from 0. |
| `target.<path>` | text | For a target made of several arguments: one part per argument, named by its JSON pointer's tokens joined with dots (`/account/id` gives `target.account.id`). |
| `mixedScript` | boolean | The target mixes writing systems, which can hide a look-alike name. |
| `nonAscii` | boolean | The target has characters outside ASCII. |
| `hold.request_too_large` | `true` | On the `denied` record of the same rule: the call was too large to hold. |
| `operatorKey` | keyed hash | On the `completed` record of an operator's release (`quota.operator_release`): the operator, as a pseudonym keyed like `principalKey`. |
