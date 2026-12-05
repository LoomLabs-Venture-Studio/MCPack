# ADR-003: Plan binding

**Status:** Proposed (the board accepts). Revised 2026-12-01 after the QA review (F-5, F-8, F-10, F-11, F-14, F-16, L-13). Revised 2026-12-05 for the board's decisions that day: an approved hold runs on approval and the agent checks back for the result (§5), with the approver rule (§5.2); the approver API, hold events and attestation are in ADR-004. The same day's CTO review and QA fix round added the caller-status hook, tenant scoping, cross-copy dedupe, the CAS scope of a run, tombstones, and at-most-once as the stated guarantee. The open decisions are listed at the end.
**Date:** 2026-12-01, revised 2026-12-05
**Phase:** 16, SDK 2.x and identity spike (question 9; informed by questions 4 and 8)
**Threat model:** `16-THREAT-MODEL.md`, written first. This ADR meets R-4, R-5, R-6, R-9 (it proposes the plan recovery hints), R-15, R-16, R-22, R-23, R-24 and R-25, and the part of R-7 that concerns reserved arguments. Threats addressed: TM-07, TM-10–TM-21, TM-30–TM-38, TM-59–TM-61 and TM-63.
**Evidence:** `spike/results/q09-plan-binding.json`, `q04-mrtr-hold.json`, `q07-code-exec.json`, `claude-code-q8.jsonl`, `claude-code-d4.jsonl`, `board-desktop-d4.jsonl`, `board-cursor-d4.jsonl`, `smoke-gate.json`

## Context

Phase 18 adds `declare_intent`: the agent states its goal, tools and limits, and the gate checks every later call against the approved plan. The roadmap requires that the binding handle one principal running several jobs at once, each with its own plan.

The spike tested two ways for a call to show which plan it belongs to:

| Binding | Two concurrent jobs, one principal (`q09`) |
|---|---|
| **Explicit:** a `plan_handle` argument on every gated call | Each call is charged to its own plan. Job A's third call is refused against A's limit, and job B can't use a tool outside B's plan. |
| **Implicit:** one active plan per principal | *Replace:* job A's next call is refused once job B declares. *Merge:* job B can spend job A's refund budget, so the plan widens instead of narrowing (TM-12). |

With protocol sessions removed in 2026-07-28 (ADR-001), there is no connection to hang an implicit plan on either.

## Decision

### 1. Explicit per-call binding with a principal-bound plan handle

- `declare_intent` returns a `plan_handle` (`pln_` followed by 192 random bits). Every call to a tool that needs a plan must carry it.
- The gate looks the plan up by the hash of the handle and checks, in this order:
  1. same principal (`budgetKey`)
  2. plan status `approved`
  3. not expired, and the policy hash is unchanged
  4. the tool is in the plan
  5. canonical arguments are within the plan's limits
  6. the per-principal rolling caps have room (Phase 18)
- **Wire text when a check fails:** one of a **small fixed set of recovery hints** about the caller's own plan, plus a `decisionId`. The set is "not valid for this caller, declare a new plan", "waiting for approval", "expired, declare a new plan", "tool not in the plan" and "would exceed the plan limits". The rules, scores and limit values behind the decision go only into evidence (R-9). These hints concern a plan the caller owns and tools the caller can already see, so they reveal nothing hidden, and the prototype's agents needed them to recover.
  - **Board decision needed:** the roadmap calls `PLAN_REQUIRED` "the one instructive refusal". This ADR proposes widening that to the fixed set above for plan-check failures. Risk-engine denials stay generic.
  - **Hold texts** (§5.1, §5.5) are a separate fixed set, about the caller's own hold: held, approved and running, outcome unknown, not approved, expired. A `refused` hold reuses the plan hints above.
- A plan handle presented by another principal is refused exactly like an unknown handle (TM-07). Tested in `q09`.
- One principal can hold any number of open plans at the same time.

### 2. Reserved arguments

- The gate reserves two argument names on gated tools: `plan_handle` and `hold_id`. It strips them before forwarding, and the upstream sees exactly the validated canonical payload (TM-20).
- A call that carries `hold_id` is a check-back: it returns the hold's status or stored result and never runs anything (§5.5).
- At startup, the gate **refuses to start** if a tool schema already declares a reserved name. The names can be configured for deployments that need different ones.
- Top-level names were chosen over a nested `_mcpack` object because real agents handled top-level `plan_handle` reliably (see "Evidence on agent behavior" below). A nested object adds a shape the agent has to get right.

### 3. Plans

- `declare_intent` arguments are strictly validated: unknown keys rejected, a bounded goal length, 1 to 10 unique tool names, and integer limits within bounds.
- A plan can only narrow the rulebook:
  - **Named tools** must be visible to the caller and not forbidden. Otherwise the result is a generic "Plan denied", which never says which tool (TM-19).
  - **Within the automatic caps** the plan is approved by rule.
  - **Above the caps** the plan is **held** for a person. Its handle is minted at once but works only after approval.
  - **Missing limits** default to the cap, not to unlimited.
- The plan records principal, tools, limits, usage, policy hash, expiry and the goal text. The goal text is never used in a decision (TM-10).
- Plans and their usage live in the durable `StateStore` (ADR-001). The handle is stored only as a hash (TM-13).

### 4. Budgets

- **Reservation before dispatch:** one compare-and-set batch increments the plan's usage and records an operation ID. The "authorized" evidence record for that call is durable before dispatch (`q09`: 100 concurrent calls against a budget of 10 gave exactly 10 effects).
- **After the result:** a commit record is written without waiting for `fsync`.
- **Uncertain outcomes stay charged** (TM-16; `q10-durability`: 16 in-flight reservations at `kill -9` stayed charged).

### 5. Holds and approvals (revised 2026-12-05: the gate runs an approved call itself)

On 2026-12-05 the board decided that an approved hold runs on approval, and that the agent checks back for the result. This replaces the earlier design, in which the agent retried with the same arguments, `plan_handle` and `hold_id` after being told of the approval, and that retry executed the call. Now **nothing the agent sends can execute a held call.** The approval screen is built outside MCPack. MCPack ships the mechanism: the approver API, hold events and a developer command-line approver (ADR-004 decisions 10–12).

#### 5.1 Holding a call

- A call the gate holds (over the per-call cap, or an engine `hold`) returns `HeldResult`: a normal tool result with `hold_id`, `decision`, `expires_at` and this fixed text:

  > `HELD: This call needs a person's approval before it runs. Do not call it again to retry. If it is approved, MCPack runs it by itself, never more than once. To get the outcome, call the same tool again with only the hold_id argument set to <hold_id>. That returns the stored result and never runs the call a second time. (decision <decisionId>)`

- Before it answers, the gate commits one durable batch: the hold (`pending`), its sealed request (§5.3), the `held` evidence record and a `hold.created` event (ADR-004 decision 11).
- **Approver role.** Each hold records the role that may approve it: the engine's `Decision.hold.approverRole`, or else the rulebook's default. If there is neither, nobody could approve the hold, so the call is denied with the generic refusal instead of being held (fail closed).
- **Dedupe.** An identical call (same principal, same plan, same keyed content hash) while a hold is pending returns the same hold. The dedupe key includes the plan ID.
  - **Across copies** (QA M1). The batch that creates the hold also writes a dedupe index entry, keyed by a keyed hash (content key) of the principal key, plan ID and content hash, with `expect: 0`, so it commits only if no such entry exists. If another copy created the same hold first, the batch conflicts; the gate then reads the entry and returns that copy's hold. The entry is deleted in the batch that moves the hold out of `pending`, and with the hold when it is closed at a switch.
  - **A dedupe hit on an expired hold** (QA second round, LOW-5). On a hit, the gate checks the existing hold's expiry. If it has expired but the expiry sweep hasn't reached it yet, it is not returned: one batch moves it to `expired` (deleting its stored request and index entry, and writing its `expired` evidence and `hold.expired` event) and creates the new hold with a new index entry. The batch's `expect` covers the old hold and the index entry, so it conflicts if another copy acted first, and the gate then starts again.
- **Limits.** A cap on pending holds per principal (TM-36). A call whose canonical request is larger than `PERSISTED_LIMITS.heldRequestBytes` is denied, not held, because it can't be stored. A call whose worst-case `authorized` record, with a maximum-size attestation and approver fields, wouldn't fit the record limit is also denied, not held (`record_too_large` in evidence; ADR-004 decision 12).
- **Expiry.** Set by the server, and never later than the plan's expiry.

#### 5.2 Who may approve (rule AR, board decision 2026-12-05)

Approvals and denials come only through the approver API (ADR-004 decision 10), never from the agent's channel. A decision counts only if all of these hold. Otherwise it is refused, the hold is unchanged, and an `approval` evidence record notes the refused attempt (the approver's pseudonymous key and the rule that refused it).

1. **A verified approver.** The approver authenticates to the approver API with their own token, verified by the same identity hook as callers (`IdentityResolver` with `endpoint: 'approver'`). The token must be for the approver API's own audience: a token issued for the agent-facing MCP endpoint is refused (TM-62). A static approver principal is accepted only where the deployment explicitly enables the developer approver (ADR-004 decision 10; TM-64).
2. **The same tenant** (QA fix, 2026-12-05; CTO default, board confirms, open decision 9). The approver's `tenant` must equal the caller's `tenant` as verified when the hold was created, which the hold records (`Hold.tenant`). Two principals without a tenant count as the same tenant, which covers single-tenant deployments; one with a tenant and one without do not. The only exception is a role the rulebook explicitly names as a cross-tenant approver role. To an approver from another tenant, the hold reads as unknown (`not_found`) everywhere: in lists, in lookups and in decisions.
3. **The hold's approver role.** The role `RoleMapping` gives the approver must equal the hold's `approverRole`, or be a role the rulebook explicitly lists as able to approve for it. The role inheritance used for tool visibility doesn't apply here. To an approver without the role, the hold looks unknown (`not_found`).
4. **No self-approval, by default.** The approver and the caller must not overlap. The gate compares, by issuer and subject (the `userKey`), the caller's user and every hop of the caller's delegation chain against the approver's user and every hop of the approver's delegation chain. Any common member makes it a self-approval, which is refused (`self_approval`). The caller's identity comes from the stored request (§5.3). Comparing users rather than `budgetKey` means the same person signed in through a second OAuth client is still the same person.
   - **Hops without an issuer** (QA M6). A delegation hop with no `iss` takes the issuer of the token it came from. If the comparison is still ambiguous, because the two tokens have different issuers and an issuer-less hop on one side has the same subject as a member on the other side, the gate can't tell whether they are one identity, so it refuses (`self_approval`; evidence rule `approval.identity_ambiguous`). Fail closed.
   - **The same OAuth client** (QA M6). When both tokens carry a `clientId` and the two are equal, the approval counts as a self-approval: approving through the caller's own client is most likely the agent itself.
   - **Exception:** the rulebook may explicitly allow self-approval for a given `approverRole`; that covers all three cases above. Evidence then records `selfApproval: true`.
   - The rule covers approvals only. A person with the approver role may deny their own held call.
5. **Pending, and what the approver saw.** The hold is `pending` and not expired (`expired` otherwise). The decision carries the `statementDigest` of the hold statement the approver reviewed, and it must equal the current one (`stale_statement` otherwise). The statement covers what the approver was shown and what can't change while the hold is pending, including a digest of the displayed request (`HoldStatement.requestDigest`, ADR-004 decision 10).
6. **The first decision wins.** Exactly one decision is recorded per hold, by CAS. A repeat of the same decision by the same approver returns the current status; any other later decision gets `already_decided`.

The approval grant is bound to the approver, the principal, the hold, the plan, the keyed canonical-argument hash and the policy hash. It is recorded and used up in the same batch that starts the run or refuses it (§5.4), so it can't be used again, across restarts and copies.

**Required tests (Phase 18):**
- **AP-1** An approver with the hold's `approverRole` approves → the call runs once; evidence names the approver (pseudonymous) and the original caller. With a 4 KiB base64url attestation, the attestation appears unchanged in the grant, the `approval` record and the `authorized` record, each under the record limit, including with raw arguments in evidence. An attestation with other characters → `attestation_invalid`; over 4 KiB → `attestation_too_large` (QA L4).
- **AP-2** An approver with another role → `not_found`; the hold is unchanged; a refused-attempt record is written.
- **AP-3** Approver and caller are the same user → `self_approval`. With the rulebook allowing self-approval for that role → approved, and evidence has `selfApproval: true`.
- **AP-4** The same user through a different OAuth client (different `budgetKey`, same `userKey`) → `self_approval`.
- **AP-5** The approver appears in the caller's delegation chain, or the caller in the approver's → `self_approval`. A hop without an issuer is compared under its token's issuer; when the two tokens' issuers differ and an issuer-less hop shares a subject with the other side → refused (`approval.identity_ambiguous`). Approver and caller tokens with the same `clientId` → `self_approval`.
- **AP-6** A caller's token for the MCP endpoint presented to the approver API → 401.
- **AP-7** A call whose decision names no approver role, with no rulebook default → denied, not held.
- **AP-8** An authorized approver denies → `denied`; nothing runs; the agent's check-back says "not approved"; the stored request is deleted.
- **AP-9** A decision with an out-of-date `statementDigest` → `stale_statement`.
- **AP-10** Two approvers decide the same hold at once, through two copies → exactly one decision recorded; the other gets `already_decided`.
- **AP-11** Approval after the hold expired → `expired`; nothing runs.
- **AP-12** A static approver principal is refused unless the developer approver is explicitly enabled, and always for an HTTP deployment in enforce mode.
- **AP-13** A caller with the approver role denies their own held call → accepted.
- **AP-14** An approval of a hold whose caller the hook reports inactive → the approver API answers `ok: true`, `status: 'refused'`, `refusal: 'caller_inactive'`; a `hold.completed` event follows. A hook timeout → `ok: false`, `reason: 'caller_check_unavailable'`; the hold is still `pending`, and a later approval succeeds.
- **AP-15** Tenant scoping: an approver with the right role from another tenant → `not_found` for the list, the lookup and the decision; the hold is unchanged. A caller without a tenant and an approver with one → `not_found`. With the approver's role named in the rulebook as a cross-tenant approver role → the decision is accepted.

#### 5.3 The stored request

To run the call later, the gate must keep the exact canonical request. Until 2026-12-05 it kept only a keyed hash.

- **What is stored:** the canonical `{tool, args}` with reserved arguments removed, the caller's `Principal` as verified when the hold was created, the caller's role, the plan ID, the policy hash, and the per-hold salt of `requestDigest` (QA NEW-M1; ADR-004 decision 10). Never the caller's token. A plan hold stores only the caller's principal and role.
- **Protected at rest.** Sealed with AES-256-GCM (Node's built-in `crypto`, no new dependency) under the deployment's **request key**, which comes from deployment configuration and is never written to the journal (ADR-001 §5, TM-48). The sealed form names its method and key (`SealedBlob`: `aes256gcm:<keyId>:…`), as hashes do (R-19).
  - **Associated data** (QA L3): a purpose label (`request` or `result`), the hold ID and the hold's keyed content hash. So a sealed request can't be moved to another hold, and a sealed result can't be passed off as a request.
  - **Nonces** (QA L3). Every seal uses a fresh random 96-bit nonce from Node's CSPRNG. Counter or derived nonces are never used, because copies seal independently and would repeat each other's counters.
  - **Seal limit per key** (QA L3). At most 2^32 seals per key, the NIST SP 800-38D bound for random 96-bit nonces. Each copy counts its seals per key in the `StateStore`, in the same batch as the seal, and the gate sums the counts. From half the limit it warns; at the limit it denies new holds (generic refusal) until the request key is rotated.
- **Checked before use.** The gate opens the seal, recomputes the keyed content hash from the canonical request, and runs the call only if it equals `Hold.contentHash`. A request that can't be opened or doesn't match is refused (`request_unreadable`) and never run.
- **Where.** In the `StateStore`, under its own key per hold, so every copy of the deployment can run it (ADR-001 §4.7). Like every state record, it is covered by the chain.
- **Deleted** in the batch that moves the hold to a final state: after the call ran (completed, failed or uncertain), or when the hold is denied, refused, expires or is closed. Deleting removes it from the state view at once. Its bytes leave the disk at the next compaction, which must run at least daily while the journal holds deleted sealed data. Sealed requests count as raw data under the raw-data retention setting (L-14).
- **Key rotation.** A new request key seals new requests and results. The old key stays available for opening only until nothing sealed under it remains (QA L2): every hold sealed under it is final, **and** every result sealed under it has passed its retention. A result is sealed under the key active when it is stored, so it can outlive its request's key. Then the old key can be destroyed, which also makes any copy left in old journal bytes or backups unreadable.
- **Size.** At most `heldRequestBytes` (8 KiB) before sealing, so the record stays under the 16 KiB record limit.

#### 5.4 Running on approval

When an approver approves a pending call hold (ADR-004 decision 10), the gate checks and starts the call in **one CAS batch**. It checks, in order:

1. The hold is `pending` and not expired. A hold leaves `pending` only once, so this CAS makes the run happen at most once, across copies too.
2. The stored request opens and matches the content hash (§5.3). It gives the caller's principal and role as verified when the hold was created. A request sealed under a key ID this copy doesn't have is not a failed check: the decision is refused (`request_key_unavailable`) and the hold stays `pending` for a copy that has the key (ADR-001 §4.7 item 10; QA M4).
3. **The caller is still active,** if the deployment configured a caller-status hook (`CallerStatusCheck`, ADR-004 decision 1; added 2026-12-05). The gate asks it about the principal from check 2, never about the approver.
   - `true`: continue.
   - `false`: final. The hold becomes `refused` with `caller_inactive`; evidence records `caller.inactive`.
   - The hook throws, or doesn't answer within its timeout (default 5 s): **fail closed for that decision** (QA L5; CTO default, board confirms, open decision 6). The decision is refused (`caller_check_unavailable`) and no grant is recorded; evidence records the refused attempt with `caller.check_failed`. The hold stays `pending` until it expires, so the approver can try again.
   - **Bounded re-calls.** When the batch conflicts and the gate starts again from check 1 (below), it reuses the hook's answer for the same hold and the same decision for up to 30 s instead of asking again. After that, or for a new decision, it asks again.
   - No hook configured: this check is skipped, and the residual risk in the case table applies.
4. The plan the hold belongs to (`hold.planId`) exists, is `approved` and isn't expired, and its policy hash equals both the hold's and the current rulebook's.
5. The tool is still visible to the role that `RoleMapping` gives the stored principal under the current configuration, and it is in the plan.
6. The plan budget and the per-principal rolling caps have room. The charge goes to **the hold's own plan**, never to another plan, and is reserved in this batch, so it happens once.

**What the batch's CAS covers** (QA M2). The batch's `expect` lists the versions of the hold, the plan, and every rolling-cap counter it charges, as read for checks 4 to 6. Any change since then makes the batch conflict, for example another copy spending the plan's last unit or deciding the hold, and the gate starts again from check 1. Expiry is checked again at commit time: the batch carries `notAfter`, the earlier of the hold's and the plan's expiry, and the store refuses the batch if its clock has passed that time when the batch is appended under the write lock (`CommitBatch.notAfter`, ADR-004 decision 8).

**Where checks 2 and 3 run.** The gate opens the stored request and calls the hook just before the batch, outside the write lock, because the hook may wait on the network and the lock is never held across a network wait (ADR-001 §4.7). The batch's CAS, which covers the hold, the plan and every rolling-cap counter it charges, together with its `notAfter` (above), then makes sure nothing changed while the hook ran; on a conflict the gate starts again from check 1. Plan holds don't call the hook: approving a plan runs nothing, and every later call under the plan is verified as usual.

**If every check passes,** the batch records the approval grant, moves the hold to `executing` with an execution ID and a deadline (the handler timeout plus a margin), reserves the budget, and writes the `approval` and `authorized` evidence records and a `hold.decided` event. **The evidence is durable before the upstream sees the call.** The gate then dispatches the call with its own upstream credentials.

**What the handler receives on a run on approval** (QA L12). The run has no caller connection and no caller token. In build mode, the handler gets its usual handler context (`MCPackHandlerContext` in v1.1) with the stored principal and role, the decision ID, the hold ID and `trigger: 'approval'`. It gets no `authInfo`, no transport session and no way to reach the client: no progress notifications, no sampling or elicitation requests, and no `_meta` from the original request. In wrap mode, the in-process proxy sends the call to the wrapped server over its in-memory client, as for any call, so the wrapped handler sees that in-process session and no caller identity. A tool whose handler needs anything from the original request beyond its arguments must not be holdable; the rulebook can mark it so that it is denied rather than held.

**If check 1 fails, check 2 meets an unknown request-key ID, or check 3's hook errors or times out,** the decision itself is refused (`expired`, `already_decided`, `request_key_unavailable` or `caller_check_unavailable`) and nothing is recorded as a grant; an expired hold moves to `expired`, any other hold stays `pending`. **If any of checks 2 to 6 fails,** the batch records the approval, moves the hold to `refused` with a fixed reason (`request_unreadable`, `caller_inactive`, `plan_expired`, `policy_changed`, `tool_not_available` or `over_limits`), deletes the stored request, and writes the evidence and a `hold.completed` event. Nothing runs. The approver API answers with the reason.

**After the call:**
- **A result came back,** whether a success or a tool error result. One batch, with a CAS that expects the hold in `executing` or `uncertain` with this execution ID (QA L6), stores the result sealed like the request and capped at `heldResultBytes` (8 KiB; a longer result is stored cut short, marked `truncated`, with its full length). The same batch moves the hold to `completed`, or `failed` for a tool error result; commits the reservation as for a direct call (§4); deletes the stored request; and writes the `completed` evidence and a `hold.completed` event.
- **Timeout, lost reply, or the executing copy died:** the hold becomes `uncertain`. The executing copy marks it at its handler timeout; if that copy died, the expiry sweep (ADR-001 §4.7) marks it once the deadline has passed. The budget stays charged (TM-16). **The gate never runs it again by itself.** Settling it is an operator action recorded as evidence.
- **A late result** (QA L6), one that arrives after the hold was marked `uncertain`, settles the hold only through that same CAS: status `executing` or `uncertain`, same execution ID. If an operator has already settled the hold, the late result goes to evidence only, as a `completed` record marked late, and the hold is unchanged.

**The cases the board asked to define:**

| Case | What happens |
|---|---|
| Approval after the hold expired | Refused with `expired`. Nothing runs, and the hold moves to `expired` |
| Approval after the plan expired | The hold becomes `refused` with `plan_expired`. Nothing runs. A plan held for approval and approved after its own expiry is refused the same way (L-13) |
| The policy changed between the hold and the approval | `refused` with `policy_changed`. Nothing runs. The agent's check-back tells it to declare a new plan |
| The upstream fails or times out during the run | A tool error result: `failed`, with the result stored. A timeout or lost reply: `uncertain`, still charged, never re-run automatically |
| Budgets | Reserved once, in the batch that starts the run. The reservation then follows the direct-call rules (§4) |
| Whose authority the call runs under | The original caller's: their principal, role, plan and budgets, as verified when the hold was created. The approver is recorded next to them in evidence and never becomes the caller |
| Whether the caller's credentials are needed at approval time | No. MCPack never forwards a caller's token upstream (TM-02), so the run uses the gate's own upstream credentials, like every call. The caller's token may have expired by then. Whether the caller is still active is the caller-status hook's job (check 3), not the token's |
| The caller's access was revoked between the hold and the approval | **With a caller-status hook:** `refused` with `caller_inactive`; nothing runs and nothing is charged. If the hook errors or times out, that decision is refused (`caller_check_unavailable`) with no grant, the failure is recorded, and the hold stays `pending` until it expires, so an approver can try again. **Without one:** the call runs if it is approved before the hold expires. That residual risk is bounded by the hold's expiry, never later than the plan's, and approvers can deny (threat model §4) |
| Several copies | Any copy can run the call; the batch's CAS on the hold lets only one copy start it (ADR-001 §4.7) |

#### 5.5 The agent's check-back

- **A call that carries `hold_id` is a status check. It never runs anything and never charges anything.** This replaces "retry with the same arguments plus `hold_id` executes".
- The agent calls the same tool again, directly or through `call_tool`, with `hold_id`. Other arguments are optional; if present, their keyed content hash must equal the hold's, so a check-back can't be mistaken for a different call. A `plan_handle`, if present, is ignored: the run uses the hold's own plan.
- The hold must belong to the caller's principal and be for this tool. Otherwise the answer is the same as for an unknown hold.
- **Where it sits in the pipeline** (QA L12). The gate parses the raw request and rejects duplicate and forbidden keys (§5a), resolves identity, and checks that the caller's role can see the tool (`Unknown tool` otherwise). Then, if `hold_id` is present, it takes the check-back branch, **before** the schema's `required` checks and before every plan check: a check-back may leave out the tool's required arguments, and it never needs a plan. Arguments that are present are validated and compared through the keyed content hash, as above.
- **Fresh read before "unknown"** (QA M1). Before answering as for an unknown hold, the gate reads the hold again with `get(…, {fresh: true})`, so a hold another copy has just created isn't reported as unknown.
- What it returns:

  | Hold | Check-back returns |
  |---|---|
  | `pending` | `HeldResult` again |
  | `executing` | `HeldResult`, with the fixed text "approved and running; check back shortly" |
  | `completed`, `failed` | The stored upstream result, exactly as stored. Repeated check-backs return the same result |
  | `uncertain` | `HoldStatusResult`: the outcome is unknown, and MCPack won't run the call again by itself |
  | `denied` | `HoldStatusResult`: not approved |
  | `expired`, `closed` | `HoldStatusResult`: expired; call the tool again to ask for a new approval |
  | `refused` | `HoldStatusResult` with the plan recovery hint for its reason (§1), or the generic refusal for `tool_not_available`, `request_unreadable` and `caller_inactive` |

- **Safe against replay.** A check-back only reads state. Repeating it, replaying it, or sending it through another copy changes nothing.
- **Result retention and the tombstone** (QA L1). A stored result is kept for the result retention period (default 24 h, under the raw-data retention setting), then deleted. The hold stays as a minimal final-status tombstone (hold ID, principal key, tool, final status, refusal reason, `finishedAt`) until the later of the end of result retention and its plan's expiry plus a margin (default 24 h). While the tombstone exists, a check-back returns the status (`HoldStatusResult`, with `completed` or `failed` once the result is gone), and another approval gets `already_decided`. After the tombstone is gone, the hold ID is unknown. By then the plan has expired, so an identical call needs a new plan and a new approval anyway.

#### 5.6 Plan holds

- A plan above the automatic caps is held (§3). Approving it marks the plan `approved`; nothing runs. The approver rules of §5.2 apply.
- An approval that arrives after the plan's own expiry is refused (L-13).
- The agent learns the outcome by using its `plan_handle`: until the approval, a gated call gets "waiting for approval" (§1).

#### 5.7 Prototype differences

- **The prototype executes on the agent's retry.** `gate.ts` `resumeHold` runs the held call when the agent retries with `hold_id` after approval. That is the design §5.4 and §5.5 replace.
- **Defect F-5 in that path.** `resumeHold` also runs ahead of every plan check: no plan status or expiry check, and dedupe without the plan. QA's repros show dispatch 6 h after the plan expired, dispatch with `plan_handle: "pln_garbage"`, and plan B's identical held call returning plan A's hold and charging plan A. Under §5.4 the agent supplies nothing that picks the plan or triggers the run, so this class of defect can't occur; tests H-1 to H-7 keep it covered.
- **No stored request.** The prototype keeps only an unkeyed hash of the arguments, so it can't run a call on approval.

#### 5.8 Required tests (Phase 18)

- **H-1** Approval after the plan expired → `refused` (`plan_expired`); nothing runs.
- **H-2** A call carrying `hold_id` with a missing, garbage or other plan's `plan_handle` → never runs and never charges. A run on approval charges only `hold.planId`.
- **H-3** The same arguments held under plans A and B give two holds. Approving B's hold charges only B.
- **H-4** Approval after a policy change → `refused` (`policy_changed`); nothing runs.
- **H-5** A hold's expiry is capped at its plan's expiry. Approval after the hold expired → `expired`; nothing runs. An identical call after the hold expired but before the sweep → the old hold becomes `expired` and a new hold is created in the same batch; the expired hold is never returned (LOW-5).
- **H-6** After a run, restart (cleanly and after `kill -9`), then approve again and check back: nothing runs a second time, and the check-back returns the stored result. This is ADR-001 T-R1; QA found no test today (F-8).
- **H-7** A check-back with modified arguments, or with another hold's ID → refused like an unknown hold; nothing runs.
- **H-8** Caller-status hook returns `false` → `refused` (`caller_inactive`); nothing runs and nothing is charged; evidence has `caller.inactive`; the check-back returns the generic refusal.
- **H-9** The hook throws, or doesn't answer within its timeout → the decision is refused with `caller_check_unavailable` (HTTP 503) and no grant; the hold stays `pending`; evidence has a refused attempt with `caller.check_failed`; nothing runs. Once the hook recovers, a new approval decides normally.
- **H-10** The hook is called with the caller's principal from the stored request, never the approver's, and never while the write lock is held. A hold changed by another copy while the hook ran → the batch conflicts and the gate starts again from check 1 (one run at most). Under 100 forced conflicts within 30 s, the hook is called once for that decision.
- **H-11** No hook configured → the call runs on approval with the caller's token long expired (as RA-8); the residual risk is documented, not tested away.
- **RA-1** At most once: two approvers approving the same hold through two copies, with 100 concurrent check-backs → one upstream effect, one `executing` transition. **Stale budget across copies** (QA M2): copy A spends the plan's last unit with a direct call while copy B, having read the plan before A's commit, runs an approved hold → B's batch conflicts on the plan or cap version, re-checks, and refuses with `over_limits`; total charges never exceed the budget. **Expiry at commit:** a run whose batch waits for the write lock past the hold's or plan's expiry is refused by `notAfter`.
- **RA-2** Upstream timeout during the run → `uncertain`, still charged, never re-run; the check-back says so.
- **RA-3** Upstream tool error → `failed`; the check-back returns the stored error result.
- **RA-4** The executing copy is killed after the starting batch → `uncertain` once the deadline passes; never re-run.
- **RA-5** Evidence order: the `approval` and `authorized` records are durable before the upstream stub sees the call.
- **RA-6** The stored request is gone from the state view when the hold is final, and its bytes are gone from the journal directory after the next compaction (byte scan).
- **RA-7** A sealed request copied onto another hold fails to open (associated data) → `refused` (`request_unreadable`); nothing runs. A sealed result copied into the request's place fails to open (purpose label) the same way. Two copies sealing at once never reuse a nonce (random nonces; a statistical check over 10^6 seals finds no repeat).
- **RA-8** The caller's token expired before the approval → the call still runs; evidence names the original principal and the approver.
- **RA-9** **Byte scan for argument-derived data** (QA NEW-M1, F-13). After held calls with low-entropy arguments (amounts 0 to 20,000, a few invoice IDs) are approved, denied and expired, and after compaction, the journal directory holds nothing unkeyed derived from the arguments: no raw argument value, no unkeyed digest (`sha256`, `sha384` or `sha512`) of any argument or of the canonical request, and no salt. A brute force over the argument space, using everything in the journal, reproduces no persisted `statementDigest`.
- **RA-10** **Record size** (QA second round, LOW-4). With raw arguments in evidence and facts near their cap, a call whose worst-case `authorized` record wouldn't fit is denied at hold time (`record_too_large`). For every held call, a decision with a maximum-size attestation fits all three records that carry it. A forced overflow at decision time gives `record_too_large`, never `attestation_too_large`.
- **CB-1** Check-back while pending returns `HeldResult`; after completion it returns the stored result, the same on 10 repeats, with one upstream effect in total.
- **CB-2** Check-back from another principal → the same answer as an unknown hold.
- **CB-3** A 2026-07-28 MRTR retry carrying the sealed `requestState` behaves exactly as a check-back.
- **CB-4** After the result retention period, the check-back returns only the status, from the tombstone; another approval gets `already_decided`. After the tombstone's end (plan expiry plus the margin), the check-back gets the unknown-hold answer.

#### 5.9 Reconciling, MRTR and `inputResponses`

- **Uncertain reservations** (timeout, lost reply) stay charged and need a reconcile path: an idempotent retry with the same operation ID, or an operator action recorded as evidence. They also need a handler timeout. The prototype has neither (QA L-13).
- **MRTR is optional.** For 2026-07-28 clients that declare elicitation, the gate may return `InputRequiredResult` with an elicitation ("held for approval; an approver will act; continue later") and an HMAC-sealed `requestState` that carries only the `hold_id`, bound to the principal. A retry with that `requestState` is a check-back (§5.5) and never runs anything. The durable hold stays the source of truth. MRTR is not the baseline because:
  1. **A state-only round fails:** the reference client paces state-only rounds at 250 ms (`REQUEST_STATE_ONLY_LEG_PACING_MS`, client 2.4.0) for at most 10 rounds, so it gives up after about 2.5 s (`q04` M-A1).
  2. **An impatient client user exhausts the rounds** without waiting for the approver (`q04` M-A3).
  3. **2025-era clients can't do it.** On the stateless fallback the server can't send requests to the client (`q04` M-A7).
  4. **Wrong channel:** the client's user is not necessarily the approver.
- **What `inputResponses` can and can't do:** they are only a "check again" signal. A forged `{approved: true}` produced zero effects (`q04` M-A4, TM-30).
- **Tampered or replayed `requestState`** is refused by the codec's HMAC and principal binding (`q04` M-A5 and M-A6, TM-33).

### 5a. Argument parsing (requirement R-16)

- **Arguments must be own properties of the schema.** Keys are checked with an own-property test (`Object.hasOwn(schema.properties, key)`), and arguments are parsed into null-prototype objects.
- **`__proto__`, `constructor` and `prototype` are rejected outright.**
  - The prototype's `k in props` test accepts inherited names (`constructor`, `toString`, `hasOwnProperty`, `__proto__`, `valueOf`, `__defineGetter__`), and they reach the handler (QA F-10, `gate.ts:264`). This affects ungated tools as well.
- **Duplicate JSON keys are rejected** from the raw request body, before the SDK parses it (QA F-16).
  - Today the last value wins, so `{"amount":100,"amount":4999}` refunds 4999. Every component inside the prototype sees the same value, but a first-wins reader would not.
- **Required test (Phase 18 test 7):** a fuzz case for each of these, over both stdio and HTTP.

### 6. Refusal text

- `PLAN_REQUIRED` is the one instructive refusal (R-9). It only appears for tools the caller can see. The wording used in testing is fixed in `16-THRESHOLDS.md` §1.2.
- Advertising `plan_handle` in the schema that `search_tools` returns is allowed and recommended. In the spike, Claude Code declared a plan **before** its first call in 10 of 10 trials when the hint was present (`claude-code-q8.rescored.jsonl`).
- With the hint removed, Claude Code recovered from the refusal in 10 of 10 trials: refusal, then `declare_intent`, then a retry with the handle, with two tool calls between refusal and success and exactly one effect each (`claude-code-q8.jsonl`, the `nohint` trials).

## Evidence on agent behavior (Q8)

| Condition (Claude Code 2.1.333, `claude-opus-5-5`, `call_tool` surface) | Trials | Pass under the pre-registered definition | Completed with exactly 1 effect |
|---|---|---|---|
| Plan hint in the schema | 10 | 0 of 10 (the refusal path was never exercised, because the agent declared first) | 10 of 10 |
| No plan hint (the refusal is the only signal) | 10 | **10 of 10** (Wilson 95%: 0.72–1.00) | 10 of 10 |
| Pre-registered surface (no `call_tool`) | 1 | 0 of 1 (the client can't call `refund_payment`, see ADR-002) | 0 |

**Status against the threshold:**
- **As pre-registered, Claude Code's Q8 result is a fail.** It scored 0 of 1 on the pre-registered surface (the client can't call unlisted tools), and 0 of 10 by definition with the plan hint.
- **The 10 of 10 no-hint result is a labelled re-run** under the thresholds' change rule, on a changed surface and without the hint.
- **Q8 needs two clients** at 8 of 10 or better, and has one. The board's 2026-12-05 session ran D4 only, so Q8 on Claude Desktop or Cursor was not run (`clients/BOARD-RUNBOOK.md` §2; report §4).

## Alternatives considered

| Alternative | Why not |
|---|---|
| One active plan per principal | Misattributes or widens plans when jobs overlap (`q09`). |
| Plan carried in `_meta` | The model can't set `_meta`; the client controls it. It also differs by client. |
| Plan bound to a session handle | Same as explicit binding, plus another handle. ADR-001 keeps session handles optional and separate. |
| MRTR as the only way to hold a call | See §5. Kept as an optional enhancement. |
| The agent's retry with `hold_id` executes the approved call (this ADR until 2026-12-05) | Replaced by run on approval (§5.4). The retry path let agent input trigger execution, which is how F-5 happened, and depended on the agent coming back at all. |
| Signed self-contained plan tokens (no server state) | Can't enforce a budget, a single-use approval or atomic reservations without server state, and can't be revoked when the policy changes. |

## Consequences

- **Phase 18 implements this binding.** What the prototype shows (corrected after QA, F-5 and F-8):
  - Test 4 (a plan handle minted for A is rejected for B): **shown** (`q09`).
  - Test 5 (100 concurrent calls against a budget of 10 give 10 effects): **shown** (`q09`).
  - Test 2 (a needs-plan tool refuses calls without a plan; calls over the count or amount are denied or held): **shown on the main path only.** The hold path bypasses the plan checks (F-5).
  - Test 8 (approval rejected for a modified plan, another held call, after expiry, or a second time): **partly shown.** Only second use within one process and cross-principal use ran.
  - Test 10 (a restart doesn't restore spent budget **or used approvals**): **shown for budgets only.** Used approvals across a restart are untested (F-8).
  - Tests H-1 to H-11, RA-1 to RA-10 and CB-1 to CB-4 (§5.8), AP-1 to AP-15 (§5.2) and the argument tests (§5a) are required in addition.
- **Phase 18 builds run-on-approval** (§5.4), the sealed stored request (§5.3), the check-back (§5.5) and the approver rule (§5.2), with the approver API and hold events (ADR-004 decisions 10–12). The prototype has none of these; its approver is a local command with a shared token and no role or self-approval check.
- `declare_intent` and gated tool schemas get `plan_handle` and `hold_id`. ADR-004 fixes the types.
- Docs must say that a plan handle is a capability bound to the principal, and that the goal text is never trusted.

## Open decisions for the board (to accept ADR-003)

**Decided by the board on 2026-12-05, and written into this ADR:**
- **Run on approval** (§5.4): when a valid approval arrives, the gate runs the held call itself, at most once; an `uncertain` run is settled by an operator (open decision 10). The agent checks back with `hold_id` (§5.5); nothing the agent sends executes a held call.
- **Who may approve** (§5.2): the hold's `approverRole` is enforced, and self-approval is refused unless the rulebook allows it.
- **The approval screen is built outside MCPack;** MCPack ships the approver API, hold events and a developer command-line approver (ADR-004 decisions 10–12).

**Still open:**

1. **Wider set of instructive refusals** (§1): allow a small fixed set of plan recovery hints for plan-check failures on the caller's own plan:
   - not valid for this caller
   - waiting for approval
   - expired
   - tool not in the plan
   - would exceed the plan limits

   The roadmap names `PLAN_REQUIRED` as "the one instructive refusal". Risk-engine denials stay generic either way. The prototype's agents relied on these hints to recover.
2. **Reserved argument names:** top-level `plan_handle` and `hold_id` (as tested) rather than a nested `_mcpack` object.
3. **Plan hint in schemas** (§6): advertise `plan_handle` in the schemas `search_tools` returns. With the hint, agents declared a plan up front 10 of 10 times.
4. **MRTR is optional, not the baseline,** for holds (§5).
5. **Defaults for stored data** (§5.3, §5.5): held requests and results capped at 8 KiB each; results kept 24 h; tombstones kept until the plan's expiry plus 24 h; at most 2^32 seals per request key; compaction at least daily while deleted sealed data remains.
6. **Revoked callers** (§5.4): accept an **optional caller-status hook** (`CallerStatusCheck`, ADR-004 decision 1). When a deployment configures it, the run on approval checks it first and fails closed. **Hook semantics (CTO default after QA L5):** `false` is final and refuses the run (`caller_inactive`); an error or a timeout (default 5 s) refuses that decision (`caller_check_unavailable`) without recording a grant, and the hold stays `pending` until it expires so the approver can retry; one hook answer is reused for up to 30 s across conflict retries of the same decision. When a deployment doesn't configure it, a residual risk remains and is documented: a caller revoked after the hold was created can still have the call run if it is approved before the hold expires, bounded by the hold's expiry (never later than the plan's) and by approvers' ability to deny.
7. **Approver rule details** (§5.2): no role inheritance for approval (an explicit list instead), and a caller with the approver role may deny their own held call.
8. **Q8 has one client** (Evidence on agent behavior). The A4 acceptance criteria ask for the plan-declaration test on at least 2 real clients. Run Q8 on Claude Desktop or Cursor before accepting this ADR, or accept it with Q8 on Claude Code only.
9. **Tenant scoping for approvers** (§5.2 rule 2): an approver may decide only holds whose caller is in the approver's own tenant, unless the rulebook explicitly names the approver's role as a cross-tenant approver role. This is the CTO's default after QA's review of 2026-12-05; the board confirms it.
10. **At most once** (§5.4; QA L10): the guarantee for a run on approval is **at most once**, not exactly once. An approved call starts at most one time; a run whose outcome is unknown (`uncertain`) stays charged and is settled by an operator, never re-run automatically. The board accepts this as the guarantee.
