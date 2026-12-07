# Phase 17: the default tool surface by token cost (FU-05)

**Measured:** 2026-12-07, 50-tool synthetic corpus. The 28-tool Stripe corpus was not measured: `STRIPE_SECRET_KEY` was not set (the harness printed "Stripe corpus skipped: STRIPE_SECRET_KEY not set").
**Harness:** `test/harness/surface-cost.ts` (`npx tsx test/harness/surface-cost.ts`). The JSON report (`test/harness/surface-cost-report.json`) is gitignored; the numbers below are copied from it.
**Decides:** D-17-32. Until the CTO decides, `tools/list` stays `search_tools` + `call_tool`.

## Purpose

Clients only let the model call listed tools, so MCPack lists `call_tool` next to `search_tools`. FU-05 asks whether MCPack should also list each caller's role-visible tools, and whether that should be the default. This file measures the token cost of both surfaces and recommends one. The CTO decides.

## Method

- **Estimate.** Characters of serialised JSON divided by 4 (the v1.1 harness method). Numbers are character counts of serialized JSON payloads, not actual LLM tokens. Estimated tokens use a chars/4 approximation. No tokenizer dependency is added.
- **Through the real gate.** `assemble` builds the gate build mode serves; `connectGate` connects an SDK 2.x client to it over `InMemoryTransport`. One assembly per role, with the role as `defaultRole` (a static principal).
- **Roles (synthetic corpus).** `all`: `'*'` (50 tools). `narrow`: `create_`/`list_` of customer, invoice, refund and payment (8 tools). `mid`: `create_`/`list_` of the first 13 corpus resources, customer to session (26 tools). The visible set is read from the gate: a tool is visible when a direct call through the gate is not refused. All three matched their configured lists.
- **Measures, per role:**
  - **(a)** `tools/list` of the `call_tool`-only surface: the result JSON exactly as the gate sent it.
  - **(b)** (a) plus the role-visible tools with full schemas, in the gate's wire form (`toSdkTools`). Listing is not implemented, so (b) is the (a) payload with those tools appended: what the setting would send.
  - **(c)** (b) with names and descriptions only: what a deferred-loading client (one that loads schemas on demand, such as Claude Code) keeps in context.
  - **(d)** per-task discovery on the `call_tool` surface: the 10 queries of `perf-bench.ts`, each run once, cold (no session handle), `limit` 5, at detail `names`, `descriptions` and `full`. Per call it counts the `search_tools` arguments JSON (what the model writes) plus the result text (what the model reads). A query that returns no tools is a miss; it still costs a call and is counted.
  - **(e)** break-even: `ceil(((b) − (a)) / mean per-call cost)` at each detail level, and the same for (c). It is the number of `search_tools` calls listing must save before its extra `tools/list` cost is repaid.
- **What it does not model.** Both a listed tool and a search result stay in context for the rest of the conversation, so the comparison is of one-time context cost; prompt caching and per-turn re-sending affect both alike and are not modelled. Round-trip latency, and whether a model picks the right tool from a long list, are not measured.

## Results: 50-tool synthetic corpus

Estimated tokens (chars/4); characters in brackets.

### Tool list (a), (b), (c)

| Role | Visible tools | (a) `call_tool` only | (b) + visible, full schemas | (c) + visible, names and descriptions | (b) − (a) | (c) − (a) |
|---|---:|---:|---:|---:|---:|---:|
| all | 50 | 409 (1,635) | 6,253 (25,011) | 2,683 (10,731) | 5,844 | 2,274 |
| mid | 26 | 409 (1,635) | 3,464 (13,853) | 1,600 (6,399) | 3,055 | 1,191 |
| narrow | 8 | 409 (1,635) | 1,348 (5,391) | 775 (3,099) | 939 | 366 |

### Discovery on the `call_tool` surface (d)

10 cold queries, `limit` 5. Misses: 1 of 10 in every role ("show all coupons" returns nothing).

| Role | `names`: 10-query total / per call | `descriptions`: total / per call | `full`: total / per call |
|---|---:|---:|---:|
| all | 573 / 58 | 2,390 / 239 | 6,189 / 619 |
| mid | 573 / 58 | 2,390 / 239 | 6,189 / 619 |
| narrow | 548 / 55 | 2,267 / 227 | 5,867 / 587 |

### Break-even (e): `search_tools` calls listing must save

| Role | Full listing vs `names` | vs `descriptions` | vs `full` | Names-and-descriptions listing vs `names` | vs `descriptions` | vs `full` |
|---|---:|---:|---:|---:|---:|---:|
| all | 103 | 25 | 10 | 40 | 10 | 4 |
| mid | 54 | 13 | 5 | 21 | 5 | 2 |
| narrow | 18 | 5 | 2 | 7 | 2 | 1 |

`full` is the default detail level and the one a model needs before it can call a tool, so the `full` columns are the realistic comparison. The `names` and `descriptions` columns are a lower bound on discovery cost: a model that searches at those levels still needs the schema (a second `search_tools` call with `tools`) before calling.

## Results: 28-tool Stripe corpus

Not measured: `STRIPE_SECRET_KEY` was not set. If the CTO wants it, run `STRIPE_SECRET_KEY=… npx tsx test/harness/surface-cost.ts` on the CTO's machine (the key never enters the repository; Stripe schemas are not written to the report) and the executor regenerates this file from that report. Stripe roles are by list order (names are not known in advance): `all`, `narrow` (the first 7 tools), `mid` (the first half).

## Reading the numbers

- **A full listing of every tool is the vanilla surface.** For `all` it costs 5,844 extra tokens up front, repaid only after 10 full-detail searches. That gives back most of what MCPack exists to save.
- **Small roles repay listing quickly.** For `narrow` (8 tools) a full listing costs 939 extra tokens and is repaid after 2 full-detail searches; a deferred-loading client (c) repays it after 1.
- **Listing removes search misses for listed tools.** One query in ten found nothing; a listed tool needs no query.
- **Listing costs every caller every time, discovery only when needed.** A conversation that calls no tool, or one tool, pays (b) − (a) for nothing.
- **TM-51.** A client that only calls listed tools pushes operators to list every tool. If listing exists only as an opt-in per deployment, varies only by the caller's role (SEP-2567), and `call_tool` stays listed, the disclosure is no wider than what `search_tools` already gives that role.

## Recommendation

**`opt-in-listing`, default off.** Keep `search_tools` + `call_tool` as the default for everyone. Add `listVisibleTools?: boolean` (default `false`): when `true`, `tools/list` also lists the caller's role-visible tools after `search_tools` and `call_tool`.

Reason: the default stays the smallest surface, so nothing changes for existing deployments and the large-role case (break-even at 10 searches) is never forced on anyone. Operators with small roles (up to about 8–10 tools) save tokens after 1–2 discovery calls, avoid search misses and a round trip, and get a surface that clients which only call listed tools handle. The cost is one setting to document and test, and the TM-51 pressure, which the role-only rule keeps within what `search_tools` already reveals.

The alternative, `call-tool-only`, is the right choice if the CTO prefers no new configuration in Phase 17; the numbers above would then justify revisiting it only for narrow-role deployments.

## Decision

Decision: call-tool-only (CTO, 2026-12-07). An opt-in listing setting can be added later without a breaking change, so v2.0 keeps the smallest surface and configuration. The measured gain is small where listing is cheap (narrow roles repay after about 2 full searches) and the cost is large where it is not (all-tools listing adds about 5,844 tokens and repays only after about 10 full searches). The Stripe corpus and the real-client results (17-20) are not in yet; revisit opt-in listing in v2.1 with that evidence.

Applied: no source change. `tools/list` stays `search_tools` + `call_tool` for every caller; no setting is added (17-19 Task 3).
