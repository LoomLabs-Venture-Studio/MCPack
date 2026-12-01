# ADR-003: Plan binding

**Status:** Proposed (the board accepts)
**Date:** 2026-12-01
**Phase:** 16, SDK 2.x and identity spike (question 9; informed by questions 4 and 8)
**Threat model:** `16-THREAT-MODEL.md`, written first. This ADR meets R-4, R-5 and R-6, and the part of R-7 that concerns reserved arguments. Threats addressed: TM-07, TM-10–TM-21 and TM-30–TM-37.
**Evidence:** `spike/results/q09-plan-binding.json`, `q04-mrtr-hold.json`, `q07-code-exec.json`, `claude-code-q8.jsonl`, `claude-code-d4.jsonl`, `smoke-gate.json`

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
- A plan handle presented by another principal is refused exactly like an unknown handle (TM-07). Tested in `q09`.
- One principal can hold any number of open plans at the same time.

### 2. Reserved arguments

- The gate reserves two argument names on gated tools: `plan_handle` and `hold_id`. It strips them before forwarding, and the upstream sees exactly the validated canonical payload (TM-20).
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

### 5. Holds and approvals

- **The baseline is handle-and-poll.**
  - A call over the per-call cap returns a normal tool result with `hold_id` and an instruction to retry with the same arguments plus `hold_id`. An identical held call from the same caller dedupes to the same hold.
  - On retry the gate checks: same principal, same tool, same canonical-argument hash, hold `approved`, not expired, same policy.
  - It then marks the hold `used` and reserves the budget in one compare-and-set batch (single use, TM-31 and TM-32).
- **Approvals** come only through the approver channel, with the approver's identity verified. An approval grant is bound to the approver, principal, hold, plan, canonical-argument hash, policy hash and an expiry set by the server.
- **MRTR is optional.** For 2026-07-28 clients that declare elicitation, the gate may return `InputRequiredResult` with an elicitation ("held for approval, continue once approved") and an HMAC-sealed `requestState` that carries only the `hold_id`, bound to the principal. The durable hold stays the source of truth. MRTR is not the baseline because:
  1. **A state-only round fails:** the reference client paces state-only rounds at 250 ms (`REQUEST_STATE_ONLY_LEG_PACING_MS`, client 2.4.0) for at most 10 rounds, so it gives up after about 2.5 s (`q04` M-A1).
  2. **An impatient client user exhausts the rounds** without waiting for the approver (`q04` M-A3).
  3. **2025-era clients can't do it.** On the stateless fallback the server can't send requests to the client (`q04` M-A7).
  4. **Wrong channel:** the client's user is not necessarily the approver.
- **What `inputResponses` can and can't do:** they are only a "check again" signal. A forged `{approved: true}` produced zero effects (`q04` M-A4, TM-30).
- **Tampered or replayed `requestState`** is refused by the codec's HMAC and principal binding (`q04` M-A5 and M-A6, TM-33).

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

The Q8 threshold needs **two** clients at 8 of 10 or better. Claude Desktop and Cursor are awaiting the board's run (`clients/BOARD-RUNBOOK.md`).

## Alternatives considered

| Alternative | Why not |
|---|---|
| One active plan per principal | Misattributes or widens plans when jobs overlap (`q09`). |
| Plan carried in `_meta` | The model can't set `_meta`; the client controls it. It also differs by client. |
| Plan bound to a session handle | Same as explicit binding, plus another handle. ADR-001 keeps session handles optional and separate. |
| MRTR as the only way to hold a call | See §5. Kept as an optional enhancement. |
| Signed self-contained plan tokens (no server state) | Can't enforce a budget, a single-use approval or atomic reservations without server state, and can't be revoked when the policy changes. |

## Consequences

- Phase 18 implements this binding. Its acceptance tests 2, 4, 5, 8 and 10 are already shown in prototype form.
- `declare_intent` and gated tool schemas get `plan_handle` and `hold_id`. ADR-004 fixes the types.
- Docs must say that a plan handle is a capability bound to the principal, and that the goal text is never trusted.
