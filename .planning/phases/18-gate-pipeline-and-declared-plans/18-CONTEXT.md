# Phase 18: Gate pipeline and declared plans - Context

**Gathered:** 2026-12-07
**Status:** Planned, plan-checked and revised (2026-12-07). The board signed off `18-RULEBOOK-DRAFT.md` on 2026-12-07 (plan 18-04, done). Revised again 2026-12-07 for the board-approved genericity additions (D-18-29), async startup (D-18-28, approved) and upstream env (D-18-30).
**Source:** the CTO's Phase 18 analysis (scope, locked decisions, open questions), the accepted Phase 16 design (ADR-001 to ADR-004), Phase 17's results (`17-20-SUMMARY.md`, `17-FU05-surface.md`), and the board's answers of 2026-12-07.

**How to read the labels.** Decisions here are **D-18-01** onward. D-17-nn are Phase 17's (`17-CONTEXT.md`). R-n, TM-nn, RT-nn, FU-n as in `17-CONTEXT.md`. Test IDs from the ADRs (PH, SP, PT, H, RA, CB, RD, AP, AV, VW, EV, FL) are cited as they are. Phase 18's own test families: **RS** raw scan, **SS** state store, **KP** keys and key providers, **SE** sealing and digests, **RB** rulebook, **RE** risk engine, **PL** pipeline, **DI** `declare_intent`, **QU** quotas, **GN** non-payment (generic) cases, **MR** MRTR, **PX** proxy, **AC** approval connector, **CLI** developer approver, **LC** latency CI.

<domain>
## Phase Boundary

**Goal (ROADMAP.md):** every `tools/call` goes through one deterministic decision pipeline; tools that need a plan run only inside an approved one; calls above the caps are held for a person and, once approved, run by the gate itself, at most once.

**In scope:**
- The nine-stage pipeline of ADR-003 §1 for direct calls and `call_tool`, with the raw-byte scan and canonical forwarding.
- `declare_intent`, plans, secret caps, targets, admission limits; atomic reservations, rolling caps, cumulative thresholds, direct-call reconcile.
- Holds, check-back, run on approval (single copy), dead letters, `CallerStatusCheck`, `ProofVerifier`.
- The `StateStore` contract and an in-memory store; ADR-004-shaped evidence and outbox records written in the same batch.
- Deployment keys: config fields, a key-file helper, a pluggable `KeyProvider`; AES-256-GCM sealing, HMAC codecs, salted digests.
- The public `rulebook` config (signed off 2026-12-07; generic `measure` read by the gate from the arguments, JSON-Pointer argument paths, composite and per-element targets, shared conditions for deny and hold, `sideEffects`; every tool listed in enforce mode) and the `RiskEngine` interface with a rule-only reference engine.
- The approver API (Unix socket), `HoldView`, attestation, signed hold-event webhooks, the approval-connector interface with a reference webhook connector, and the developer CLI `mcpack-approve`.
- Optional MRTR hold prompt; proxy mode with exactly one upstream; latency CI; FU-06, FU-09..13, FU-16.

**Not in scope:**
- Durable file journal, multi-copy sharing, the restart and cross-copy forms of H-6, RA-1, RA-4, RA-5, RA-12(b), FL-3, AP-10 (Phase 19).
- Sealed rulebook loading by hash, the evidence chain and sink, checkpoints, keyed-hash agility (Phase 19).
- Vague-search fallback (17-20 finding 4) and the ADR-004 v1 revision (Phase 20).
- Response hook, watch mode, separate-OS-user check (Phase 21).
- Several upstreams (v2.1). Vendor secret-manager providers (documented examples only). The approver API on Windows.

**Requirements this phase owns (35):** REQ-v2-decision-pipeline, REQ-v2-risk-engine, REQ-v2-declare-intent, REQ-v2-rolling-caps, REQ-v2-forward-canonical, REQ-v2-direct-call-reconcile, REQ-v2-proxy-upstreams, REQ-v2-mrtr-optional, REQ-v2-dev-approver, REQ-v2-latency-cpu-ci; R-2, R-4, R-5, R-6, R-7, R-9, R-15, R-16, R-22, R-23, R-24, R-25, R-26, R-27, R-28, R-31, R-32, R-35; FU-06, FU-09, FU-10, FU-11, FU-12, FU-13, FU-16.

</domain>

<decisions>
## Implementation Decisions

| ID | Decision | Source |
|---|---|---|
| D-18-01 | **Surface.** `tools/list` = `search_tools`, `declare_intent`, `call_tool` for every caller. `declare_intent` is also reachable as `call_tool({name:'declare_intent'})`, with identical validation and results (an exception to D-17-08; `search_tools` and `call_tool` stay refused as inner names). The server sends `notifications/tools/list_changed` when the surface changes, where the connection allows it. | board, 2026-12-07 |
| D-18-02 | **Hold mechanism.** Default: `HeldResult` with `hold_id`, check-back (M-B). MRTR in-client form is opt-in (`holdPrompt: 'mrtr'`, default `'none'`). Its input schema has one OPTIONAL boolean defaulting to `true`, so one Accept suffices. Any answer means only "check again"; it never authorises. | board, 2026-12-07 |
| D-18-03 | **Keys.** Four deployment keys (request, `requestState` HMAC, content/pseudonym, webhook), each with a key ID, supplied as config fields; an optional key-file helper that refuses group- or world-readable files, symlinks and files not owned by the process user; a pluggable async `KeyProvider` so keys can come from secret managers. Core ships the interface plus the config and file providers only. No new dependencies, no new env vars. Vendor providers are out of scope; adapter examples may be documented. Keys are loaded once at startup; failure refuses startup. | board, 2026-12-07 |
| D-18-04 | **Rulebook.** The CTO drafts the public `rulebook` config shape in `18-RULEBOOK-DRAFT.md`. The board signs it off (plan 18-04) before any plan that implements or depends on it executes. **Signed off 2026-12-07** (D-18-23..27). | board, 2026-12-07 |
| D-18-05 | **Approvals, easiest integration first.** Phase 18 ships the approver API (ADR-004 dec. 10), signed hold-event webhooks (dec. 11), and a small public approval-connector interface/helper on top (receive hold event, fetch `HoldView`, present, call approve/deny), a reference webhook connector example, and `mcpack-approve` built on the same interface. No new runtime deps. | board, 2026-12-07 |
| D-18-06 | **MRTR form shape** (17-20 finding 3): one optional boolean `continue`, `default: true`, not required. | CTO, 2026-12-07 |
| D-18-07 | **Storage.** Phase 18 builds the `StateStore` contract and an in-memory store; all tests run against the interface. **Enforce mode with gated tools refuses to start outside tests until Phase 19's durable journal exists. No release cut from `main` between Phase 18 and Phase 19 can enforce.** | CTO, 2026-12-07 |
| D-18-08 | **Evidence before Phase 19** (17-20 finding 2). ADR-004-shaped `EvidenceRecord`s (and hold-event outbox entries) are written in the same store batch as the state change. Chain, sink and keyed hashing of records come in Phase 19. MCPack's log, not the chat, is the record of approvals. | CTO, 2026-12-07 |
| D-18-09 | **Proxy.** Minimal proxy to exactly one upstream through the SDK `Client`; config `upstreams: [{ id, ... }]`; a second entry is refused ("several upstreams arrive in v2.x"). **stdio upstreams only in Phase 18;** a Streamable HTTP upstream is refused and deferred to a later phase. Upstream env per D-18-30. | CTO, 2026-12-07 |
| D-18-10 | **Latency CI.** Measure W1 (ungated no-op) and a plan-gated call with an in-memory reservation, at N=1 and N=32, judged by the board's method (15 paired repetitions, Hodges–Lehmann 95% CI upper bound) on a pinned runner image. The blocking job uses that method on the gated workload. A miss is a human checkpoint escalated to the board; the bound is never loosened. 18-21 re-measures on the final pipeline. CI also checks zero runtime dependencies. PH-2's timing class runs in its own statistical job with an A/A control, outside the coverage suite; its text/shape check stays blocking. | CTO, 2026-12-07 |
| D-18-11 | **Approver API POSIX-only in Phase 18.** On Windows, starting the approver listener fails with a clear error naming the deferral. | CTO, 2026-12-07 |
| D-18-12 | **Follow-ups.** FU-13: document the strict fired-rule re-check (no code change). FU-09: a `mixedScript` fact on targets mixing Unicode scripts in `HoldView`. FU-12: a metric and evidence rule `plan.unused_burst` for bursts of unused auto-approved plans. FU-16: per-role `aboveCapPerDay` in the rulebook. FU-11: a re-dispatch excludes the hold's own executions from its cumulative re-check. FU-10: tests AV-1..3, CB-5. | CTO, 2026-12-07 |
| D-18-13 | **17-20 findings carried.** (1) Nothing may depend on `tools/list` being called; every state is keyed on the principal. (2) MCPack's log is the approval record (D-18-08). (3) The MRTR form toggle fix (D-18-06). (4) Vague-search fallback is Phase 20, out of scope. | CTO, 2026-12-07 |
| D-18-14 | **ADR-004 freeze (D-17-12).** No ADR is edited. Type changes Phase 18 needs are logged in "ADR-004 change log for Phase 20" below and in each plan's summary. | CTO, 2026-12-07 |
| D-18-15 | **Pipeline precedence.** ADR-003 §1's nine stages; the first stage that refuses decides; nothing later runs. Five fixed plan hints; engine and rulebook refusals stay generic; caps never disclosed. | ADR-003 §1, dec. 1 (verified) |
| D-18-16 | **Handles.** `pln_` 192 bits and `hold_` IDs via `src/handles.ts`, stored only as keyed hashes under the content key; foreign and unknown handles share one code path (PH-2). | ADR-003 §1; ADR-001 §5 (verified) |
| D-18-17 | **Reserved arguments** `plan_handle` and `hold_id` at top level on every tool; a user schema declaring one stops startup; `search_tools` advertises `plan_handle`. Caller `_meta` keys under `mcpack/` are stripped. | ADR-003 §2, §6; R-31 |
| D-18-18 | **Admission defaults:** 32 open plans, 32 pending holds per person, 60/min burst 20, 10,000 deployment-wide; 3 above-cap plan requests per 24 h (per role, D-18-12); a plan hold counts ≥ 15 min. | ADR-003 §3 (verified) |
| D-18-19 | **Run on approval** at most once, by the gate; checks 1–7 incl. `CallerStatusCheck` (fails closed, 5 s, 30 s reuse) and `rules_changed`; idempotency key `mcpack-idk2-` + 128 bits never shown to the agent. | ADR-003 §5.4; ADR-004 board item 11 |
| D-18-20 | **Sealing.** AES-256-GCM from `node:crypto`, random 96-bit nonces, associated data, seal counter per key, 8 KiB caps, results 24 h, tombstones. | ADR-003 §5.3; ADR-001 §5 (verified) |
| D-18-21 | **Developer approver.** Static principal only when explicitly enabled and only on the local socket (or opt-in loopback); never for HTTP in enforce mode; token file mode 0600; evidence `approverKind:'static'`. `mcpack-approve` is a `bin` in core using `node:util` `parseArgs`. | ADR-004 dec. 10 (verified); REQ-v2-dev-approver |
| D-18-22 | **Core stays zero runtime dependencies.** `node:crypto`, `node:http`, `node:net`, `node:util` only. | DEC-BOARD-04 |
| D-18-23 | **Every tool needs a rulebook entry in enforce mode;** startup refuses otherwise. `{ needsPlan: false }` is the one-line entry for harmless tools. So the in-memory-store guard (D-18-07) applies to every enforce deployment with a rulebook. | board, 2026-12-07 |
| D-18-24 | **Plan caps:** default `'*'` table plus optional per-role tables. | board, 2026-12-07 |
| D-18-25 | **Hard rules declarative only:** `forbiddenFor` and `denyIf` (the `Condition` operators: gt, lt, eq, in, notIn, matches, notMatches, exists, notExists); anything richer in a `RiskEngine`. | board, 2026-12-07 |
| D-18-26 | **One approval threshold per tool,** for the single call or the same-target cumulative sum in the window. | board, 2026-12-07 |
| D-18-27 | **Generic rulebook.** `amount` → `measure` (`{ arg, of?, unit }`, free unit label: rows, emails, GB, USD cents); caps use `calls` and optional `measure`; one measure per tool (multi-unit tools out of v2.0). | board, 2026-12-07 |
| D-18-28 | **Async startup.** Keys load in one async startup step (plan 18-22); `createMCPackServer` becomes async (returns a Promise), `mcpack()` already is. Public API change. **Approved by the board 2026-12-07;** recorded in the 2.0 upgrade notes (18-21). | board, 2026-12-07 |
| D-18-29 | **Generic rulebook additions** (genericity review G1–G11, board-approved): per-tool plan limits on the wire; `ArgPath` (JSON Pointer) and `measure.of` value/length/bytes, so measures are read from arguments, never self-reported; `target.each`, multi-part `target.arg` (per-part patterns, D-18-35), `target.capture`, `posixPath`; one `Condition` type for `denyIf` and `hold.when` (booleans, `notIn`/`notMatches`/`exists`, any-element match); `hold.targetPattern` removed; `approvalThreshold` optional; usage window per (person, tool) without a target; 8 KiB held-request limit and held-result truncation documented; `sideEffects: 'none' \| 'retryable' \| 'once'` replaces `effectFreeOnError` (`none`: a timeout fails, no dead letter). Declarative, hashable, one measure per tool. G12/G14 deferred; G13/G15 are RiskEngine/docs matters. | board, 2026-12-07 |
| D-18-30 | **Upstream env.** A spawned stdio upstream gets `PATH` plus only the variable names the developer lists in `upstreams[0].env`; nothing else is inherited. Test PX-5: a secret in the parent env never reaches the upstream. | board, 2026-12-07 |
| D-18-31 | **Vocabulary** (genericity review D): budget → quota, charge → reserve/usage, spend → use, amount → measure in Phase 18 docs, plans, test names (BU-* → QU-*) and new code. ADR texts are untouched until the Phase 20 revision. | board, 2026-12-07 |
| D-18-32 | **Conditions see canonical target values.** A `Condition` on an argument that is (part of) the target sees the canonical value; any `Condition` may declare its own `canonicalise`. Startup warns when an `eq`/`in`/`matches` condition reads a canonicalised target argument. Test GN-6 (`env:'Prod'` is held). | CTO, 2026-12-07 |
| D-18-33 | **Plan caps and plan-hold approver.** A role table overrides `'*'` per tool; a tool missing from it falls back to `'*'`; a tool in neither is always plan-held. A plan hold for a tool without `hold` goes to the required top-level `planApproverRole` (per-role override allowed). Validation refuses a rulebook without one. Test DI-9. | CTO, 2026-12-07 |
| D-18-34 | **Absent arguments.** A missing pointer makes every operator false except `exists`/`notExists` (new). A missing measure argument refuses the call (generic refusal). Startup warns when the measure argument isn't `required`. Tests RE-7, PL-5, RB-18. | CTO, 2026-12-07 |
| D-18-35 | **Composite targets.** Per-part `pattern` list of the same length; parts stored and hashed as a canonical JSON array (no separator character); shown labelled by argument name (`repo: x`, `branch: y`), never joined; `capture`/`each` refused on a composite; on the wire a composite target is a `string[]`. `canonicalise` steps always run in the fixed order whatever the listed order. Tests RB-17, HV-1, DI-10. | CTO, 2026-12-07 |
| D-18-38 | **Target variants (review A-M2).** When a target's raw value differs from its canonical form, the default is the generic refusal; a rule may set `target.onVariant: 'forward'` to send the canonical value to the tool instead. With `capture`, the comparison is on the whole value before capture. SP-4's spelling variants are now refused by default, not held. | board, 2026-12-07 |
| D-18-39 | **Measures are non-negative safe integers (reviews A-H1, B-H1).** A measure that isn't one is refused at stage 5 (generic refusal); usage changes take an explicit release flag and never read it from the sign; validation warns when the measure argument's schema has no `minimum >= 0`. | CTO, 2026-12-07 |
| D-18-40 | **Conditions fail closed (review A-H2).** `null` counts as absent; a deny or hold condition whose operand has the wrong type matches (deny or hold), never silently passes; `anyOf`/`oneOf` argument types resolve to a type set; any-element matching over an empty array for a deny or hold condition matches. Strict parsing enforces `const`, `pattern`, `maxLength`, `minimum`/`maximum` and refuses a `false` sub-schema. | CTO, 2026-12-07 |
| D-18-41 | **Caps stay secret (reviews A-M1, B-M2, B-M3).** No response may depend on a cap value except approve-or-hold of a plan, which counts against the 3-per-24h above-cap budget. A call exceeding a limit the agent didn't request (a cap-derived limit) gets the generic refusal, not the over-limits hint; an omitted `expires_in_seconds` gets a fixed default that doesn't reveal the role maximum; a plan naming only ungated tools gets the same answer whatever the caps. | CTO, 2026-12-07 |
| D-18-42 | **Multi-approver plan holds (review B-M4).** A plan hold covering tools with different approver roles needs an approval from every distinct role (AND); the hold record and hold event carry all roles. Owned by 18-11. | CTO, 2026-12-07 |
| D-18-43 | **One content key until Phase 19 (review B-M6).** Retired content keys are refused at key load, because every keyed lookup uses the active key and rotation would silently reset quotas, caps and plans. Phase 19 adds multi-key lookup. | CTO, 2026-12-07 |
| D-18-44 | **Operation records (review B-M1, B-M5).** A result is stored only when MCPack set the operation ID (its own runs), sealed under the request key, with a retention period and sweep. A retry by operation ID re-runs a call only when the tool is `sideEffects: 'retryable'`, re-checks the plan and policy hash, and the idempotency key reaches the upstream. Per-target usage buckets past their window are swept. | CTO, 2026-12-07 |
| D-18-45 | **Every accepted call fits its record (R1-C-10).** An `each` target takes at most 130 elements, and at most 8 rolling caps may name one tool (more is refused at load). The operation record stores window charges grouped, each key's digest once, so the worst-case tool (plan, `approvalThreshold`, 8 rolling caps, 128-byte name) fits the 16 KiB record limit at 130 targets; arithmetic in `MAX_TARGET_ELEMENTS`'s TSDoc. Role cap tables without `aboveCapPerDay` take `'*'`'s. | CTO, 2026-12-08 |
| D-18-46 | **Per-person reservation queue (perf probe, P1-1).** In one process, one person's calls take turns from the stage-6 plan check through the stage-9 reservation commit, released before dispatch; compare-and-set stays for other processes. Fixes legitimate calls refused with `quota.contention` under concurrency (bisected to R1-B-3). A person with too many calls waiting gets the generic refusal (`quota.queue_full`). | CTO, 2026-12-08 |
| D-18-47 | **Plan-call latency limit (ADR-002 decision 6).** On the board's machine, judged at each phase close and release: calls without a plan 1 ms (N=1) / 2 ms (N=32), calls with a plan 1.5 ms / 20 ms; both block. | Board, 2026-12-08 |
| D-18-48 | **CI runner latency ceilings (ADR-002 decision 6).** The CI `latency` job blocks only past 50 ms without a plan and 150 ms with a plan, at both N=1 and N=32 (GitHub's runners measure 1.5 to 5 times the board machine). | Board, 2026-12-08 |
| D-18-49 | **Pending-hold counts on decision (carry from 18-10).** An approved hold stops counting toward the person's `pendingHolds` limit when it is approved; a denied or expired one keeps counting until its original end (a plan hold at least 15 minutes), so refused requests can't be churned to dodge the limit. Owned by 18-11. | CTO, 2026-12-08 |
| D-18-36 | **Store guard restated:** enforce mode + a rulebook + the memory store is refused (SS-7, tested in wave 1 with a minimal rulebook stub). 18-19's automated verify runs the quick harness; the full 15-repetition run is its checkpoint step. | CTO, 2026-12-07 |
| D-18-50 | **RC-4 waived (stale Phase 17 tool list).** A stale list only arises when an existing v1.x/Phase 17 deployment upgrades to 2.0; a fresh 2.0 deployment lists `declare_intent` from the first `tools/list`, and there is no evidence of upgrading deployments. RC-4 is waived for 18-20; the 2.0 upgrade notes tell users to refresh clients (reconnect or restart) after upgrading. The fix (the `PLAN_REQUIRED` answer also names the `call_tool` route and `declare_intent`'s argument shape) is added only if users report breakage. | board, 2026-12-08 |
| D-18-51 | **Gate time: system clock, high-water mark, backward-step alarm (replaces ADR-001 RT-20's monotonic carry).** The gate's time is the system clock, never below the highest time the gate has used or read (its high-water mark); no monotonic stopwatch term, so a fast monotonic clock (seen on WSL2, 18-20) cannot push it ahead. If the system clock falls more than 5 s behind the high-water mark, the gate raises a clock alarm (log, metric, evidence record) and refuses time-sensitive actions (approval decisions, plan-gated calls, `declare_intent`) with a temporary refusal until the clock catches up; holds stay pending and nothing un-expires. Within 5 s the gate holds at the high-water mark without refusing. No automatic shutdown: the operator decides from the alarm. Phase 19: copies sharing a store must keep clocks within 5 s (time sync), and the high-water mark is restored from the journal at start. ADR-001's gate-time rule is rewritten in Phase 20. | board, 2026-12-09 |
| D-18-52 | **Store guard covers a risk engine (18-21 review).** Enforce mode refuses the in-memory store (outside tests) when a rulebook *or* a `riskEngine` is configured: a risk engine alone can hold calls, so its holds would otherwise live in one process's memory. Fail-closed tightening of D-18-07's intent; startup only. | CTO, 2026-12-09 |

### ADR-004 change log for Phase 20 (do not edit ADRs now)
1. Decision 5 / `RESERVED_TOOLS`: `declare_intent` reachable through `call_tool` (D-18-01); `notifications/tools/list_changed`.
2. New config `holdPrompt: 'none' | 'mrtr'` and the MRTR elicitation schema (D-18-02, D-18-06).
3. New `KeyProvider`, `KeyRing`, `KeyPurpose` types; `keys` config (D-18-03).
4. New `Rulebook`, `ToolRule`, `Condition`, `ArgPath` and related types (D-18-04, D-18-29).
5. New `ApprovalConnector` interface and helper (D-18-05).
6. `upstreams` config type for proxy mode (D-18-09).
7. `mixedScript` fact name in `HoldView` facts (no type change; documented fact) and `plan.unused_burst` evidence rule (D-18-12).
8. Named-pipe listener deferred (D-18-11); decision 10's wording needs a note.
9. Any field the in-memory `StateStore` proves missing from `StateStore` / `CommitBatch` (recorded by plan 18-02, if any).
10. `createMCPackServer` returns a Promise (D-18-28).
11. ~~`hold.targetPattern`~~ removed before coding; replaced by `hold.when` (D-18-29, G6).
12. **G1 (ADR-004):** `PlanRequest`, `Limits`, `PlanView`, `PlanContext.caps` and `PlanResult.approved` become per tool: `PlanRequest.limits?: { [tool]: { max_calls?, max_measure? } }` replaces `max_calls`/`max_amount`.
13. **G3/G5 (ADR-003 §3a, ADR-004):** the target definition covers composite and per-element targets; cumulative counters are per element; `CallContext.target` becomes an array; `PlanRequest.targets` holds composite values as `string[]`, one per part (D-18-35).
14. **G8 (ADR-003 §3a):** a tool without a target keeps its usage window per (person, tool).
15. **G11 (ADR-003 §5.4, RA-3; ADR-004 `ExecutionErrorClass` docs):** failure handling reads `sideEffects`, not "declared effect-free"; `sideEffects: 'none'` never makes a dead letter.
16. **Renames (genericity review D):** `PlanRequest.max_amount` → `max_measure`; `Limits.amount` → `measure` ("integer, in the tool's measure unit"); `CallContext.target.chargedInWindow` → `usedInWindow`; `ExecutionRecord.chargedAt` → `reservedAt`; `Principal.budgetKey` → `quotaKey`; ADR-003 §4 "Budgets" → "Quotas" (reserved, over-use); ADR-003 §3a normative sentence uses `table`/`service` instead of `amountArg`/`invoice_id` (red-team history kept); ADR-003 §5a fuzz example adds `{"force":false,"force":true}`; ADR-004 dec. 7 / dec. 10 "the amount with its unit" → "the measure with its unit"; RA-9 "amounts 0 to 20,000, a few invoice IDs" → "measures 0–20,000, a few target IDs"; the `declare_intent` schema description says "measure, in the tool's unit".
17. **Upstream env** config `upstreams[].env: string[]` (D-18-30).
18. **D-18-32..35:** `Condition.canonicalise`, `notExists`, absent-pointer semantics, `planApproverRole`, per-part composite patterns (ADR-003 §3a target definition).
19. **D-18-51 (gate time):** `EvidencePhase` gains `'clock'`; `EvidenceRecord.clock?: { event: 'raised' | 'cleared', wall, highWater, stepMs }` (a gate-level record uses placeholder caller fields; Phase 19's discriminated union should drop them); `ApprovalRefusal` (and `DeadLetterRefusal`) gains `'clock_unavailable'`, in decision 10's 503 list; the fixed wire text `CLOCK_UNAVAILABLE` joins decision 1's list (ADR-003 §1, stage 6); `CommitBatch.notAfter`'s doc names D-18-51. ADR-001: RT-20's gate-time rule is rewritten (system clock + high-water mark + 5 s backward-step alarm; no monotonic carry; steps are detected backward only).

### Claude's Discretion
- Module layout under `src/` (suggested: `src/pipeline/`, `src/state/`, `src/keys/`, `src/approver/`, `src/rulebook/`), as long as `gate.ts`, `core.ts`, `backend.ts` evolve rather than get rewritten.
- Internal names not in the public API.

</decisions>

<canonical_refs>
## Canonical References

- `.planning/phases/16-sdk2-identity-spike/ADR-001-session-identity-and-state.md` — §1 person key; §2 handles; §4.1–4.6 store, records, size caps; §5 keys; §8 dec. 6 (in-memory store test-only)
- `ADR-002-sdk-target-modes-latency.md` — §1 surface; §2 proxy; §3–§4 latency line 1
- `ADR-003-plan-binding.md` — §1 pipeline and hints (PH-1..5); §2 reserved args; §3, §3a plans, caps, targets (SP, PT); §4 budgets ("quotas" in Phase 18 docs); §5.1–5.10 holds (H, RA, CB, RD, FL); §5a raw scan; §6 refusal text
- `ADR-004-interface-contracts-v0.md` — decisions 3, 5, 6, 8, 10, 11, 12; contracts `RiskEngine`, `Plan`, `Hold`, `HoldView`, `HoldEvent`, `StateStore`, `EvidenceRecord`, `PERSISTED_LIMITS`; tests AP-1..16, VW-1..3, EV-1..2
- `16-THREAT-MODEL.md` — §3 R-n list; `16-THRESHOLDS.md` — §4 benchmark
- `.planning/phases/17-sdk-2-x-port-and-identity-foundation/17-CONTEXT.md`, `17-20-SUMMARY.md` (findings 1–4), `17-FU05-surface.md` (surface decision), `17-LT-latency.md`
- `.planning/ROADMAP.md` Phase 18 (SC1–SC6); `.planning/REQUIREMENTS.md` FU table
- Code to evolve: `src/gate.ts`, `src/core.ts`, `src/backend.ts`, `src/serve.ts`, `src/handles.ts`, `src/contracts.ts`, `src/transport/{ingress,stdio,http-edge}.ts`, `src/types.ts`, `src/index.ts`; test support `test/support/{gate-harness,identity-kit,clients}.ts`; harness `test/harness/latency-v2*.ts`
- Spike code is reference only (ADR-001 §6 defects; `spike/src/gate.ts` `resumeHold` F-5 must not be ported)

</canonical_refs>

<deferred>
## Deferred Ideas

- Named-pipe approver listener on Windows — later phase, with Windows CI
- Vendor `KeyProvider`s (Vault, cloud secret managers, 1Password) — adapter packages or docs examples
- Slack/Teams connectors — built on the approval-connector interface outside core
- Opt-in listing of role tools — v2.1 (17-FU05)
- Vague-search fallback — Phase 20
- Several upstreams — v2.1

</deferred>

## Board-visible items

Each needs the board's explicit OK before release; 18-21's board checkpoint presents this list.

1. **Upstream env** (18-18). **Decided 2026-12-07 (D-18-30):** PATH plus explicitly listed variables only.
2. **Async startup API change** (D-18-28): `createMCPackServer` returns a Promise (18-22). **Approved 2026-12-07;** in the 2.0 upgrade notes (18-21).
3. **The `mcpack-approve` bin** in the published package (18-16).
4. **New public exports:** `KeyProvider` (and config/file providers), `verifyHoldWebhook`, `ApprovalConnector` (and helper/client), `createMCPackProxy`, `Rulebook` types.
5. **The approver Unix socket** (an authenticated listener; 18-13).
6. **Outbound webhook calls** for hold events (18-14).
7. **Release guard** against publishing an enforce-capable build before Phase 19: a `prepublishOnly` check plus a CHANGELOG note (18-21).

## Risks

1. **Latency headroom.** N=1 is 0.699 ms (CI upper 0.741) against 1 ms; Phase 18 adds a byte scan, canonicalisation, HMACs and CAS commits. 18-19 measures early (after quotas); a miss goes to the board.
2. **Scale.** About 120 named tests; 22 plans in 14 waves. Plans 18-11 and 18-12 carry the heaviest coverage load.
3. **Phase 18→19 gap** (D-18-07). The `StateStore` contract must be right first time.
4. **Board items on the critical path.** 18-04, the upstream env and async startup are decided; 18-21 still presents the board-visible list.
5. **Timing test PH-2** is CI-flaky-prone; use ADR-003's pre-registered statistics and A/A control.
6. **Restructuring `gate.ts`/`core.ts`** must keep CT-1..4, RR and SR tests green.
7. **Stale client caches** (17-20 finding 1): covered by D-18-01 and checked by the board re-run 18-20.

---
*Phase: 18-gate-pipeline-and-declared-plans*
