# MCPack Roadmap — v2 Secure MCP Gate (DRAFT)

**Status:** DRAFT for board review. Not merged into `ROADMAP.md`; GSD tooling still reads the old roadmap.
**Author:** CTO
**Date:** 2026-11-29 (first draft 2026-11-23)
**Replaces (if approved):** v1.2 Partner Hub (Phases 11–15)
**Scope:** MCPack only. This repo is public, so this document covers MCPack's code, interfaces and releases, and nothing else.

**Sources:**
- `.planning/ROADMAP.md` (last updated 2026-04-27)
- `.planning/MCP-2026-07-28-STATELESS-ASSESSMENT.md` (2026-07-28, board HOLD)
- MCP specification revision 2026-07-28 and SDK 2.x (`@modelcontextprotocol/server`)
- Anthropic, "Code execution with MCP"
- Prior art for declared plans: Microsoft Agent Governance Toolkit, IntentGate, AP2 mandates, CaMeL (see Phase 18)
- Code as of `7a059be`; npm registry as of 2026-11-23
- Two external plan reviews, 2026-11-29 (findings checked against the code and folded into the decisions, v1.1.1 and Phases 16–22)

---

## 1. Why the roadmap changes

1. **v1.2 depends on things the protocol removed.** Spec revision 2026-07-28 dropped protocol sessions and `Mcp-Session-Id`, and deprecated HTTP+SSE. v1.2 Phases 12, 13 and 14 were designed around those. The board put this on HOLD in July, so v1.2 would need re-scoping in any case.
2. **Session state is broken over stateless HTTP.** v1.1 takes session state from the transport session ID, and callers that arrive without one share `'__stdio__'` (`core.ts:190`). Revision 2026-07-28 removed the session ID, so on stateless HTTP that is every caller, and caller B can be told it already holds a schema it never received.
3. **Teams putting agents on real systems need more than discovery.** They need to know who is calling, hold the agent to what it said it would do, decide deterministically, and keep a record of every decision. MCPack already sits at the point where every tool call passes, which is where those controls belong.

## 2. What v2 is

> **MCPack v2 is a gate for MCP that knows who is calling, holds the agent to a declared plan, and decides deterministically.** Every tool call is allowed, denied or held for approval against a sealed rulebook. Scoring and evidence storage are pluggable, and every decision produces an evidence record. v1's lazy discovery (`search_tools`) stays as the way in.

**What carries over from v1** (already built and tested at 99%+ coverage):
- One `search_tools` tool on `tools/list`, which already satisfies the 2026-07-28 rule that the list must not vary by connection
- Role filtering with wildcards and inheritance, applied after ranking
- Opaque denial: tools outside a role answer `Unknown tool: {name}`
- Hybrid keyword and semantic ranking
- `AnalyticsStore` decision-point events (search, call, denial, miss), which become the starting point for evidence records
- Zero runtime dependencies in core; integrations live in sibling adapter packages (DEC-BOARD-04/05)

**What is new:**

| Capability | Today (v1.1) | v2 |
|---|---|---|
| Caller identity | None. Every caller gets the static `defaultRole` (`build.ts:121`, `wrap.ts:109`) | Principal from a verified token: agent, user, issuer and delegation chain; role per principal |
| Session state | Taken from the transport session ID; callers without one share `'__stdio__'`. 2026-07-28 removed the ID, so on stateless HTTP every caller shares it | Server-minted handles bound to the principal (SEP-2567) |
| Declared plans | None | `declare_intent`: the agent states its goal, tools and limits; the gate checks every call against the approved plan |
| Call decision | Role check only | Hard rules → plan check → deterministic score → allow / deny / hold |
| Response handling | Passed through unchanged | Response hook; detectors can only raise a score |
| Policy | `RoleConfig` object in code | Rulebook loaded by hash; the gate won't start on an unsealed or mismatched rulebook |
| Audit trail | In-memory analytics; lost on restart | Evidence record for every decision → durable local buffer → pluggable sink |
| Rollout safety | — | Watch-only (shadow) mode: score and record, but never block on risk. Authentication and role checks still apply |

**What the gate covers:** only calls that pass through MCPack. Direct access to an upstream server, or actions a tool handler takes internally, are outside it, and the docs say so.

## 3. What core ships, and what plugs in

| In core (`@llvs/mcpack`) | Pluggable (interfaces in core, implementations in adapters) |
|---|---|
| Identity hook and `Principal` type; static resolver for tests and stdio | Token verification (OIDC/JWKS adapter; Google, Clerk, Okta and Entra are just issuers) |
| Gate pipeline, hard rules, `declare_intent` and plan checks | `RiskEngine`: scoring. Core ships a rule-only reference engine |
| Evidence record format, durable local buffer | `EvidenceSink`: where records are stored or sealed. Core ships a reference file sink |
| `search_tools`, roles, handles | Response detectors. Core ships the hook, not the detectors |
| Watch-only mode | Policy evaluation engines such as Cedar (sibling adapter) |

**Rule of thumb:** core holds the mechanism and simple reference implementations. Anything that encodes a particular scoring method or a particular storage backend is an adapter, and nothing in core assumes a specific one.

## 4. Board decisions

**2026-11-30:** the board approved D1–D4, D6 and D8 as recommended (D4 stays provisional until ADR-002). D5, D7 and D9 are still open and are settled by the Phase 16 results.

| # | Decision | CTO recommendation | Needed by |
|---|---|---|---|
| **D1** *(approved 2026-11-30)* | Is v2 the secure MCP gate, and is v1.2 Partner Hub superseded? | **Yes.** §8 maps each v1.2 phase to what happens to it. | Phase 16 |
| **D2** *(approved 2026-11-30)* | What does core include? | **Mechanism and reference implementations only:** interception points, the `RiskEngine` interface, decision types, `declare_intent` and plan checks, the evidence record format and sink interface, identity handles. Production scoring engines, detectors and storage backends are adapters outside core. | Phase 16 |
| **D3** *(approved 2026-11-30)* | Rebuild from scratch, or evolve this codebase? | **Evolve, as 2.0.0 in this repo.** Keep `core.ts`, `search.ts`, `roles.ts` and `analytics-store.ts`. Replace the transport layer (`wrap.ts`, `build.ts`), which is where the SDK coupling and the session bug are. | Phase 16 |
| **D4** *(approved 2026-11-30, provisional)* | Which SDK and protocol to target. | **SDK 2.x** (`@modelcontextprotocol/server` 2.4.0, protocol 2026-07-28), over stdio and Streamable HTTP. **Provisional until Phase 16 question 5.** The pass threshold is set before testing: at least two of Claude Desktop, Claude Code and Cursor complete discovery, a gated call and a held-call retry on 2026-07-28, over both transports, on pinned client and Node versions. If fewer pass, ADR-002 chooses between (a) ship v2 on SDK 2.x anyway and keep v1.1.x on SDK 1.x for those clients, or (b) defer the SDK 2.x port and build the gate on SDK 1.x first. v1.1.x moves to maintenance (security fixes only) for a period the board sets. | Phase 16 (confirm at ADR-002) |
| **D5** | Deployment shape. | **Build mode first.** Most gated deployments build their own tools. Proxy mode, for putting the gate in front of existing servers, is supported but secondary; its config takes a list of upstream servers from the start (config shape only; a working multi-server proxy is v2.x). A standalone gateway is optional and later. Keep wrap mode only if the Phase 16 spike shows it's cheap. | Phase 16 result |
| **D6** *(approved 2026-11-30)* | Identity. | **MCPack verifies who is calling; it never issues identity.** No identity provider, credential store or agent registry in MCPack. The `Principal` type is public API, so it is fixed before ADR-004. Touches auth, so it needs explicit board sign-off. | ADR-004 (Phase 16) |
| **D7** | Language. | **Stay on TypeScript.** Every consumer is TypeScript and wrap mode can't exist in another language. Revisit only for an optional gateway binary. | — |
| **D8** *(approved 2026-11-30)* | State across HTTP instances and restarts (handles, plan budgets, reservations, per-principal caps, used approvals). | **v2.0 runs as one process per deployment, with state behind a `StateStore` interface.** Budgets, reservations and used approvals must survive a restart, or a restart refills every allowance. Core ships two stores: in-memory (tests and stdio only) and a file-backed store using the same append-and-`fsync` approach as the evidence buffer. Enforce mode over HTTP refuses to start on the in-memory store. The file store takes a lock so only one writer runs (covers overlapping rolling deploys) and recovers its state before accepting calls. A shared-store adapter comes later and is the only way to run several instances. | Phase 16 (ADR-001) |
| **D9** *(new)* | What happens when evidence can't be written. | **Two cases.** *Buffer at its configured limit:* enforce mode fails closed (gated calls get a generic refusal and an alert until space frees; accepted records are never dropped); watch-only keeps going and writes a gap marker with a count of unrecorded decisions. Space is reserved below the limit for refusal records and checkpoints. *Disk or I/O failure:* enforce mode fails closed; watch-only keeps going and records the gap when writing works again. After a crash or disk failure, gap counts are lower bounds, and the record says so. | Phase 19 |

## 5. Milestones and phases

Phase numbers continue from 15 because v1.2 Phases 11–15 are still listed as deferred in `ROADMAP.md`, and §8 refers to them by number.

### v1.1.1 — Hygiene patch (not blocked; queued since July)

No runtime behavior changes.

- **H1** Fix the harness to use a fresh session per query (`stripe-harness.ts:142`). Rerun it and correct the 89.8% figure in `v1.1-release-report.md` and `10-03-SUMMARY.md` with the **measured five-query cold-session aggregate**. The 86.8% figure is query 1 only; the aggregate hasn't been measured yet.
- **H2** Document the SDK floor without narrowing the range. Keep `^1.0.0` in 1.1.1, since narrowing it in a patch drops users who are supported today. Run a test matrix to find the lowest SDK 1.x version that actually works, and record it. Narrowing the range waits for a minor release with a stated backport policy and maintenance end date.
- **H3** Promote backlog item 999.1 (CI): typecheck, vitest, a 99% statement coverage floor, and `npm audit` on PRs. The Stripe harness exits successfully without a key (`stripe-harness.ts:71`), so CI doesn't depend on it. A security product needs CI before its first gate PR.

**Done when:** the harness methodology matches its own comments and the reports show the measured aggregate, the tested SDK floor is documented, CI runs on every PR, and `@llvs/mcpack@1.1.1` is published.

### v2.0 — Secure MCP Gate

#### Phase 16: SDK 2.x and identity spike
**Goal:** Answer the open questions before anyone writes a plan. **Timebox:** 5 working days.
**Questions:**
1. Does SDK v2's `ServerContext` keep any per-connection identifier? This decides whether `{loaded:true}` schema elision can be kept at all.
2. Under 2026-07-28, how does a verified OAuth bearer token (MCP authorization spec) reach the tool handler?
3. How do we build the engine once when `createMcpHandler` builds a new server per request? The hybrid index takes about 1.2 s to build.
4. Can approval holds use MRTR `InputRequiredResult`, or do they need their own handle-and-poll pattern?
5. Which clients (Claude Desktop, Claude Code, Cursor) support 2026-07-28 and MCP OAuth today? Test against the D4 pass threshold: discovery, per-request version handling, OAuth token renewal and held-call retry, over both transports. (Confirms or changes D4.)
6. How much does wrap mode cost on v2 internals?
7. Does the gate still see and decide every call when the client writes code to call tools (Anthropic's code-execution pattern)?
8. When the gate refuses a call for lack of a plan, do Claude and Cursor agents call `declare_intent` and retry? Measure it on at least 2 real clients, with a pass rate set before the test.
9. How does a call show which plan it belongs to: a plan argument on each gated tool, or one active plan per verified caller? The answer must handle one principal running several jobs, each with its own plan, at the same time.
10. **Latency budget:** define the benchmark workload, machine and storage, measure v1.1's baseline, and set the p99 budget the gate may add. Include the durable path: `fsync` of the evidence buffer and the state store under concurrent load.
11. **Threat model** of the gate, `declare_intent`, approvals and the evidence path, done before ADR-003 and ADR-004 so the contracts reflect it.

**Outputs:**
- Spike report.
- **ADR-001 Session identity and state** (SEP-2567 handles bound to the principal; `StateStore` per D8).
- **ADR-002 SDK target and deployment modes** (confirms D4 and D5; records the latency budget).
- **ADR-003 Plan binding** (question 9).
- **ADR-004 Interface contracts, v0** (`Principal`, `RiskEngine`/`Decision`, `EvidenceSink`/`EvidenceRecord`, plan and approval types, `StateStore`), so adapter authors can build in parallel. **v0 is expected to change once**, in Phase 20; it is frozen after Phase 21, once the last hook (responses) is in.

**Done when:** the board accepts the four ADRs. ADR-001 needs D8 and ADR-004 needs D6 first.

#### Phase 17: SDK 2.x port and identity foundation
**Goal:** Two callers on one HTTP endpoint are separate principals.
- Port to SDK 2.x. Build the engine once, outside the per-request factory. Support stdio and Streamable HTTP, and implement `server/discover`.
- Add a `resolveIdentity(request) → Principal` hook at the transport boundary. Ship a static resolver in core for tests and stdio. OIDC/JWKS verification goes in a sibling adapter.
- The `Principal` type carries agent, user, issuer and delegation chain (the RFC 8693 `act` claim) from the start (D6).
- **Authorization contract:** a configured mapping from the verified token (issuer, subject, tenant, scopes) to a role and to a stable budget identity that stays the same across token refresh. The static resolver can't be enabled over HTTP by accident.
- **Default deny when gated:** v1 allows every tool when no roles are configured (`roles.ts:40`). A gated v2 deployment with no roles denies instead.
- Mint session handles bound to the principal, stored through `StateStore`. This fixes the bug where caller B gets `{loaded:true}` for a schema it never received. A schema counts as delivered only when `search_tools` actually returned it; a direct call no longer marks it loaded (`build.ts:179`).
- `search_tools` detail levels: names only, names and descriptions, or full schemas (from the code-execution article), plus an explicit way to get a full schema again.

**Done when:**
1. Two principals with different roles on one endpoint get the configured `search_tools` results and call outcomes for each role, over stateful and stateless HTTP.
2. A handle minted for A is rejected when B presents it. Two clients sharing one principal each get schemas delivered correctly.
3. An HTTP integration test with a test OIDC issuer and generated tokens (never recorded real ones) covers wrong audience, expired token, delegation, key rotation, role mapping, and the static resolver being refused over HTTP.
4. stdio behavior matches v1.1.
5. v1 behavioral tests pass, with only import and SDK-shape changes and the documented default-deny change.

#### Phase 18: Gate pipeline and declared plans
**Goal:** Every `tools/call` goes through a deterministic decision pipeline, and tools that need a plan only run inside an approved one.
- Hook points: **request** (before forwarding), **response** (after the upstream result), **session** (per principal handle).
- `RiskEngine` adapter interface: `evaluate(ctx) → Decision { outcome: allow|deny|hold, scores, rulesFired, policyHash, decisionId }`.
- Hard rules sit above the score, and a Critical score can never map to allow.
- Fail closed by default if the engine errors or times out; this is configurable.
- Wire format: role denials stay opaque (`Unknown tool`). Risk denials return a generic refusal with a `decisionId` only. The reasons go into the evidence record and never onto the wire.
- Ship a reference rule-only engine in core for tests and OSS users.
- Proxy-mode config takes a list of upstream servers (`upstreams: [...]`) from the start, so multi-server support later isn't a breaking change.

**`declare_intent`:**
- A second built-in tool next to `search_tools`. The agent states its goal, the tools it will use, its limits (number of calls, amount, time window) and an expiry.
- The rulebook marks tools as "needs a plan" and sets the caps for automatic approval. Read-only, low-risk tools can skip plans.
- A tool that needs a plan refuses any call without an approved one. The refusal tells the agent to call `declare_intent` first. This is the one instructive refusal; it only applies to tools the caller can already see, so it reveals nothing.
- The gate decides on the plan: approved by rule if it's inside the caps, held for a person if it's above them, denied if it names a forbidden tool. The engine can score the plan through `RiskEngine`. **A plan can only narrow what the rulebook allows, never widen it**, and wildcards are rejected on sensitive arguments.
- An approved plan returns a handle. Every later call is checked: same caller, not expired, tool in the plan, arguments within bounds, budget left. A call outside the plan or over its limits is denied or held.
- When a plan closes, a planned-vs-actual record goes to the evidence sink.

**Hardening** (added after the 2026-11-29 reviews):
- **Caps across plans, not just within one.** Per-principal rolling-window caps (calls and amount per tool) apply on top of each plan, so many small plans that each sit under the auto-approve cap can't add up past it.
- **Atomic budgets.** A call reserves its share of the plan and principal budget before it is forwarded, then commits or releases it. Parallel calls can't race past a limit. Budgets live in the durable `StateStore` (D8), so a restart doesn't refill them.
- **Uncertain outcomes stay charged.** Each call gets an operation ID, journalled with its reservations before dispatch. Policy and plan expiry are checked again at dispatch. If the upstream outcome is uncertain (timeout, lost reply, cancellation), the reservation stays charged until it is reconciled or an idempotent retry resolves it. A timeout alone never refunds a budget, because the upstream action may have succeeded.
- **Strict arguments before bounds, and the gate forwards what it checked.** Arguments are parsed strictly (duplicate keys and integers beyond the safe range are rejected), validated against the tool's schema and canonicalised before any limit check: exact types (`"1000"` is not `1000`), no NaN, no negative amounts where a limit applies, amounts in integer minor units, a defined canonical form for nested objects, arrays and nulls, and unknown keys rejected unless the schema allows them. Paths are checked against the resource they resolve to, not just as normalised text. The exact validated payload is what goes upstream; today wrap mode forwards the original request (`wrap.ts:142`).
- **Trusted targets for sensitive actions.** The rulebook can pin allowed targets (recipients, accounts, resources) for sensitive tools such as payments, deletes and outbound messages. Otherwise an injected plan could pass every cap by sending a permitted amount to the wrong place.
- **Approvals are single-use grants.** An approval is bound to the approver's verified identity, the principal, the plan or held-call ID, a hash of the exact plan content, the policy version and an expiry the server sets. Changing anything needs a new approval, and replaying the same approval is rejected.
- **Policy changes end plans.** Plans record the policy hash they were approved under. A new rulebook invalidates open plans.
- **What it doesn't fix:** the agent's stated goal is never trusted; only the limits are. A prompt injection that reaches the agent before it declares can shape the plan, which is why plans can't exceed the rulebook and anything above the caps needs a person.
- **Prior art:** Microsoft's Agent Governance Toolkit lists intent declaration as roadmap, not shipped (April 2026). IntentGate (hackathon) implements plan → signed token → per-call checks and names the same two weaknesses. AP2 (agent payments) has the user sign a mandate with budget and time limits. CaMeL (DeepMind research) writes the plan from the trusted request before reading untrusted data. Nobody has shipped this as a standard MCP feature.

**Done when:**
1. With the same principal, arguments, policy hash, engine version, budget state and clock, the outcome and rules fired are always the same; decision IDs may differ (property test).
2. A "needs a plan" tool refuses calls without an approved plan, and calls over a plan's count, amount or time window are denied or held.
3. A plan asking for more than the rulebook's caps is never approved automatically.
4. A plan handle minted for caller A is rejected for caller B.
5. 100 concurrent calls against a plan with budget for 10 result in exactly 10 allowed and exactly 10 effects at a test upstream that counts them (concurrency test).
6. Plans that are each under the auto-approve cap can't together exceed the per-principal cap (property test).
7. Type-confusion inputs (string numbers, NaN, negatives, duplicate keys, oversized integers, unknown keys the schema forbids, path traversal) are rejected before bounds checks (fuzz test).
8. An approval is rejected when presented with a modified plan, a different held call, after its expiry, or a second time.
9. An upstream timeout after the upstream action succeeded leaves the budget charged (fault-injection test).
10. A restart doesn't restore spent budget or used approvals (test).
11. The payload forwarded upstream is exactly the validated canonical form (test).
12. The gate's added p99 latency, including the durable write path, stays within the ADR-002 budget on the Phase 16 benchmark, checked in CI.
13. Core still has zero new dependencies.

#### Phase 19: Sealed policy and evidence plumbing
**Goal:** Every decision can be proven later, and a slow or failed sink never blocks a call.
- Load the rulebook by hash; the gate refuses to start on an unsealed or mismatched rulebook. Cedar evaluation lives in a sibling adapter.
- Deployment manifest and authorized-path schemas.
- `EvidenceSink` interface. Each record holds the principal, tool, **argument hash** (raw arguments are off by default and only recorded if the deployment opts in), plan handle, decision, scores, policy hash, timestamp and previous-record hash. Records distinguish "authorized" from "completed".
- **Keyed argument hashes and minimum facts.** Argument hashes are keyed per deployment, so low-entropy values such as amounts can't be guessed from the hash. Each record can also keep the few facts an auditor needs to check the decision (for example the amount and the limit it was checked against), as configured, redacted fields.
- **Durable local buffer**, in core with no new dependencies: an append-only file. A decision's record is written and flushed to disk (`fsync`) before the decision takes effect. The buffer has a configured size limit, and behaves per D9 when full or when writing fails. Sinks drain it asynchronously and acknowledge what they've stored. Core ships a reference file sink.
- **Checkpoints and where trust comes from.** The buffer periodically writes a checkpoint (chain-head hash and policy hash) to the sink. A hash chain alone doesn't stop whoever runs the gate from rewriting or truncating it consistently; tamper evidence depends on the checkpoints going to a store that operator can't rewrite. The reference file sink doesn't provide that, and the docs say so.
- Plans and approvals are recorded **before** the first action they cover runs.
- `AnalyticsStore` events become a view over evidence records instead of a separate store. The public analytics API (search, call, denial, miss) keeps working in 2.0, with query text kept only in the in-memory view, or any change is listed in the migration guide.

**Done when:**
1. After `kill -9` and a simulated power loss (a torn final write), every decision that took effect has its record after restart, and torn records are detected and skipped (crash and fault-injection tests).
2. With the sink down, decisions continue until the buffer reaches its limit; at the limit, enforce and watch-only modes behave as D9 says (test for each).
3. A disk write failure (not just the configured limit) behaves as D9 says (fault-injection test).
4. Replaying the buffer after a crash doesn't duplicate records the sink already acknowledged.
5. A mismatched policy hash stops startup.
6. Records contain keyed argument hashes and no raw arguments unless the deployment opted in.
7. The gate's added p99 latency, including the evidence `fsync`, stays within the ADR-002 budget on the Phase 16 benchmark storage.

#### Phase 20: Adapter conformance and end-to-end example
**Goal:** Anyone can plug in their own engine and sink and prove they behave.
- Conformance suite for `RiskEngine` and `EvidenceSink` adapters: determinism, fail-closed behavior, record ordering, buffer draining.
- End-to-end example in CI, without credentials, against a local test upstream server that records its effects: an agent declares a plan, an over-limit call is held, it is approved, and it is dispatched exactly once; the plan and approval are recorded and the evidence chain checks out. The same flow against Stripe in test mode stays as an optional manual check.
- Revise ADR-004 once based on Phases 17–19. It is frozen after Phase 21.

**Done when:** the reference engine and sink pass the conformance suite, the end-to-end example passes in CI and shows the held call dispatched exactly once, and ADR-004 v1 is published.

#### Phase 21: Response hook and watch-only mode
**Goal:** Responses can raise the risk of a session, and a deployment can run the gate without blocking anything.
- Response hook point: tool results go to the engine's detectors, which can only raise a score.
- Session drift score plumbing for each principal handle.
- Watch-only (shadow) mode: score everything, record everything, block nothing on risk. Authentication and role checks still apply, and the call forwarded upstream is identical to what it would be with the gate off.
- Mechanism for rules about data copied from one tool into another (from the code-execution article). Specific detectors are adapters.
- Property tests for four invariants: scores are monotonic, floors hold, hard rules dominate, and a session's reach (the set of tools and data classes it has touched) never shrinks.
- Freeze ADR-004 for 2.0.0 now that the last hook is in.

**Done when:**
1. Watch-only mode runs the end-to-end example with a full evidence trail and zero calls blocked on risk; role-denied calls are still denied.
2. Forwarded calls in watch-only mode match a gate-off run exactly, tested separately from the shadow verdicts.
3. The four property tests pass.
4. ADR-004 is final.

#### Phase 22: Hardening, docs and the 2.0.0 release
- Update the Phase 16 threat model and run the `/gsd-secure-phase` audit; fuzz the gate's inputs, including `declare_intent`.
- Verify the performance budget.
- Rewrite the README to lead with control, with token reduction second. Clients now discover tools on their own, so token savings alone are a weaker pitch. Write a v1 → v2 migration guide.
- Publish `@llvs/mcpack@2.0.0` and the OSS adapter packages. Board checkpoint before publishing, same as Phase 10.

### v2.x — Later (not scheduled)
- **One gate in front of many servers** (from v1.2 Phase 11): combined index, collision prefixes, routing, namespace wildcards. Scheduled when a real deployment needs it.
- **Optional gateway package** (`@llvs/mcpack-gateway`): a CLI that reads a config file, runs several servers behind one endpoint, health-checks them and passes each its own credentials. **Never:** a hosted gateway service, an admin UI, our own OAuth server or a credential store.
- **Shared `StateStore` adapter** for running several instances (D8).
- **Personal data placeholders:** swap personal data for placeholders inside the gate before it reaches the model (from the code-execution article).
- **Loop and runaway protection** beyond the per-principal caps in Phase 18.
- **Evidence export / audit endpoint.**
- **MCP Inspector demo asset** (backlog 999.2).

## 6. Critical path

Engineering speed isn't what limits this. v1.1 shipped five phases in about two days of GSD execution. The gates are board decisions:

| Needed by | Input |
|---|---|
| Phase 16 | D1–D4 |
| ADR-001 | D8 (state across instances and restarts) |
| ADR-004 and Phase 17 | D6 (identity), since it fixes the public `Principal` type |
| Phase 19 | D9 (buffer full) |

The gate is built against the rule-only reference engine and the reference file sink, so no external engine or storage backend is on the critical path.

## 7. Risks

| Risk | Mitigation |
|---|---|
| Engine- or backend-specific logic creeps into core | D2 boundary; review on every PR touching `RiskEngine` or `EvidenceSink`; reference implementations stay simple |
| SDK 2.x internals keep changing | Build mode and proxy mode use only public APIs; wrap mode, which uses private internals, is kept only if the spike shows it's cheap |
| Client support for 2026-07-28 is thin | D4 is provisional until Phase 16 question 5; v1.1.x stays maintained for older clients |
| Agents don't call `declare_intent` reliably | Phase 16 measures it with real clients; the gate refuses unplanned calls with a clear instruction to declare a plan |
| An injected prompt shapes the declared plan | Plans can only narrow the rulebook; per-principal caps apply across plans; trusted targets for sensitive tools; anything above the caps needs a person; the stated goal is never trusted |
| Restart or timeout gives budget back | Durable `StateStore` (D8); uncertain upstream outcomes stay charged until reconciled |
| Approvals replayed or reused | Single-use grants bound to approver, principal, plan or held call, plan content, policy version and expiry |
| Whoever runs the gate rewrites the evidence chain | Checkpoints go to a store that operator can't rewrite; the reference file sink is documented as not providing this |
| Personal data in evidence records | Keyed argument hashes by default; raw arguments only if the deployment opts in; minimum audit facts as configured, redacted fields |
| Interfaces change after adapter authors build to them | ADR-004 is labelled v0 with one planned revision (Phase 20), then frozen after Phase 21 |
| Gate latency hurts agent UX | Deterministic engine, no LLM in the gate; latency budget, including the durable writes, set in Phase 16 and checked in CI |
| Opaque wire denials vs auditors who need reasons | Reasons recorded in evidence; wire carries only `decisionId` |

## 8. What happens to the superseded v1.2 phases

| v1.2 phase | Disposition |
|---|---|
| 11 Multi-source composition | → v2.x. The `upstreams: [...]` config lands in Phase 18 |
| 12 `resolveRole` + `staticResolver` | → Absorbed into Phase 17, redesigned around principals and handles instead of sessions |
| 13 HTTP/SSE transport | → Streamable HTTP in Phase 17. **SSE dropped** (deprecated in 2026-07-28) |
| 14 `@llvs/mcpack-google` + Railway auth page | → A generic OIDC adapter replaces it; Google is one issuer. The auth page is dropped if Phase 16 confirms clients handle MCP OAuth themselves |
| 15 Tests, docs, publish | → Phase 22 |
| ADR `REQ-v12-search-engine-direction` | → Dropped. The hybrid ranker stays as it is; search isn't on the v2 critical path |

## 9. Next steps

1. **Board:** D1–D4, D6 and D8 approved 2026-11-30 and recorded in the Key Decisions table in `PROJECT.md`. D5, D7 and D9 wait for the Phase 16 results.
2. **CTO:** branch `planning/v2-roadmap`, commit this draft, the stateless assessment and the Sprint 0 section of `PLAYBOOK.md`, and open a draft PR (docs only).
3. **Board:** merge or close PR #2 (agent kit sync). QA reviewed it and the lockfile fix is pushed.
4. **Engineer:** v1.1.1, then the Phase 16 spike after D1–D4 and D8.
5. **After the board accepts the ADRs:** `/gsd-new-milestone` for v2.0 to regenerate `PROJECT.md`, `REQUIREMENTS.md` (`REQ-v2-*`) and `ROADMAP.md` from this draft.

## Changelog

**2026-11-30**
- Board approved D1–D4, D6 and D8 as recommended; D4 stays provisional until ADR-002. Recorded in `PROJECT.md`.

**2026-11-29 (second review)**
- v1.1.1: H1 uses the measured five-query aggregate, not query 1's 86.8%; H2 keeps `^1.0.0` and documents the tested floor; CI doesn't depend on the Stripe harness.
- D4 gets a pass threshold and a defer option. D8 requires state that survives restarts, a single writer and recovery before accepting calls. D9 separates a full buffer from a disk failure.
- Phase 16: D8 now blocks ADR-001; threat model moved here from Phase 22; latency budget covers the durable writes; plan binding must handle concurrent plans.
- Phase 17: authorization contract (token to role and budget identity), default deny when gated, HTTP integration test with generated tokens, schema-delivery fix.
- Phase 18: uncertain outcomes stay charged, strict parsing and forwarding the validated payload, trusted targets for sensitive tools, single-use approval grants; tests count upstream effects.
- Phase 19: keyed argument hashes, minimum audit facts, checkpoints and an honest statement of where tamper evidence comes from, torn-write and disk-failure tests, analytics API kept or listed in the migration guide.
- Phases 20–21: credential-free end-to-end test in CI; ADR-004 frozen after Phase 21; watch-only keeps authentication and role checks, and the gate's scope is stated.
- §1 and §2: the session bug is described precisely (callers without a session ID, which is all of them on stateless HTTP).

**2026-11-29**
- Scoped to MCPack only. Decisions renumbered D1–D9.
- After an external review: `declare_intent` hardened (caps across plans, atomic budgets, strict arguments, content-bound approvals, policy changes end plans); Phase 19 buffer made durable and bounded, with argument hashes by default; acceptance criteria made testable; D4 made provisional; D8 (state across instances) and D9 (buffer full) added; ADR-004 labelled v0 and gated on D6; Phase 16 timeboxed and given a latency-budget question.
- `declare_intent` added to Phase 18 at the board's request, with three new Phase 16 questions.

**2026-11-26**
- D5 reversed: build mode first instead of a standalone proxy.
- Items from Anthropic's "Code execution with MCP" article: code-writing client test, `search_tools` detail levels, approval limits, cross-tool data rules, README leads with control, personal data placeholders.

**2026-11-23**
- First draft.
