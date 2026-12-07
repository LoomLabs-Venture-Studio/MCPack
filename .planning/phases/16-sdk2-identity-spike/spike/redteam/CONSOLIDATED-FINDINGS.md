# Phase 16 red team: consolidated findings (three rounds)

**Date:** 2026-12-05.
**Rounds** (all three attacked `140c420`, independently):
- **claude:** `redteam/REDTEAM-CATALOG.md`, 91 attacks and 24 headless model runs.
- **gemini:** Gemini 4 Neon through Antigravity, `redteam-gemini/REDTEAM-REPORT.md`, 26 findings.
- **codex:** gpt-6.2-astra, `redteam-codex/REDTEAM-REPORT.md`, 23 findings.

**Method.** Every claim was checked here rather than taken from a report:
- **Live claims:** each team's runner was re-run on the merged test server.
  - Gemini's `run-all.ts` reproduced 115 identical result values. The only non-volatile difference was in the two-copy switch race (gemini-12), where copies A and B swap roles between runs; one copy still refuses to start.
  - Codex's two suites reproduced all 44 check outcomes exactly: `negative-suite.mjs` exits 1 on its 6 known assertion failures, `isolation-suite.mjs` exits 0.
  - The teams' committed evidence files were left as they were.
- **Paper claims:** checked against the cited ADR and threat-model lines, quoted below as `A1` (ADR-001), `A3` (ADR-003), `A4` (ADR-004) and `TM` (`16-THREAT-MODEL.md`), with line numbers at `140c420`.

**Status labels**
- **VERIFIED:** reproduced by a script, or confirmed in the design text.
- **NOT REPRODUCED:** the claimed behaviour did not recur.
- **FALSE POSITIVE:** the claim is wrong, already mitigated, or out of scope.

**Classes**
- **design gap:** the ADRs must change.
- **prototype-only:** the design already specifies the fix; add a regression test.
- **already mitigated:** the current design text covers it (cited).
- **accepted residual:** already documented as a residual risk.

**Severity** (normalised across teams):
- **HIGH:** a possible effect nobody authorised, or the loss of a stated security property.
- **MEDIUM:** a narrower breach of authorisation, confidentiality or budget accounting, or an availability problem with no workaround.
- **LOW:** a precision gap in the spec or a test, or something that needs operator error or an unrealistic scale.

## 1. Totals

### Unique issues after merging (all teams)

| Class | HIGH | MEDIUM | LOW | Total |
|---|---|---|---|---|
| Design gap | 5 | 13 | 10 | **28** |
| Prototype-only (regression test) | 3 | 7 | 9 | **19** |
| Accepted residual (already documented) | 1 | 1 | 1 | **3** |
| Rejected (already mitigated, out of scope, not reproduced) | | | | **4** |
| **Total** | | | | **54** |

### Per team: unique issues each team contributed to

| Team | Reported | Design gaps (H/M/L) | Prototype-only | Accepted residual | Rejected |
|---|---|---|---|---|---|
| claude | 30 results that got through, plus G1–G6 | **8** (3/3/2) | 17 | 3 | 1 (own XP-2 development run, not reproduced) |
| gemini | 26 findings (several multi-part) | **23** (4/12/7) | 8 | 1 | 2 sub-claims |
| codex | 23 findings | **17** (2/9/6) | 5 | 0 | 1 sub-claim |

**Overlap between teams:**
- All three found: RT-08 (automatic caps disclosed), RT-10 (what the approver sees can mislead them) and RT-18 (raw input handling).
- Two found: 14 more (RT-02 to RT-05, RT-07, RT-09, RT-12, RT-13, RT-15, RT-20 and RT-22 to RT-25).
- One team only: RT-01, RT-27 and RT-28 (claude); RT-06, RT-11, RT-16, RT-17, RT-19 and RT-21 (gemini); RT-14 and RT-26 (codex).

**Severity changes after normalising:**
- gemini rated 11 findings HIGH; 4 stay HIGH after merging (RT-02 to RT-05).
- Moved to MEDIUM:
  - gemini-05 to gemini-11 (codex-22 is the same issue as gemini-11);
  - codex-01, -02, -03 and -05; codex-07 becomes a MEDIUM prototype-only issue (P-06).
  - Reason: none of them gives an effect nobody authorised without a further mistake, by an operator or in configuration.
- RT-04 and RT-05 moved up to HIGH (claude had them at MEDIUM): two teams independently produced effects a person never approved, with zero approvals.

## 2. Design gaps (the ADRs must change), most severe first

Sources: **C** = claude, **G** = gemini, **X** = codex, followed by each team's finding IDs. "Board?" means the fix involves a trade-off, a deployment constraint or a product change.

| RT | Sev | Sources | TM | Issue | Evidence | Fix | Tests | Board? |
|---|---|---|---|---|---|---|---|---|
| RT-01 | HIGH | C (D-2; D-1, AD-7 for the credential route) | TM-42, TM-64, TM-48 | **An agent with a shell running as the gate's OS user has operator power.** One forged journal line with a valid CRC approved its own hold and refilled a spent plan, with no credential read and no approval logged. TM-64 frames the same-user risk as approver credentials only. In v2.0 the content and request keys come from configuration that user can read, so without an outside checkpoint a consistent chain rewrite goes undetected (TM residual 2) | `d-shell-agent.ts` D-2 (live); TM L140, L230; A1 L171 | State in the threat model that a same-user shell agent can rewrite state and evidence. For enforce mode, require either a separate OS user for the gate (journal, keys, approver socket) or an outside checkpoint store, which needs RT-02 fixed | **T-J1** forged state record appended: recovery refuses. **T-J2** consistent rewrite with a checkpoint store: startup refuses | **Y.** Do we require, for enforce mode, that a shell-capable agent never runs as the gate's OS user (or else an outside checkpoint store), accepting that single-user developer machines can't run enforce mode? |
| RT-02 | HIGH | G (gemini-04), X (codex-04); C (RT-01 depends on it) | TM-41, TM-42, TM-54 | **The outside anchor can't be checked.** Startup must compare the local head and `nextHash` with what the sink acknowledged, but `EvidenceSink` has only `write`, `checkpoint` and `close`: no way to read back. The sink also receives evidence records whose `prev` points to state records it never sees, so it can't verify its own chain, and dropped evidence goes unnoticed there | A1 L201, L227 require the comparison; A4 L738–744 interface; A1 L171 one chain over all records; A4 L740 `write(EvidenceRecord[])` | Add an authenticated `latestCheckpoint()` read scoped to the deployment, or a conditional append that proves ancestry. Send the sink the state-record hashes, or keep a contiguous evidence-only chain next to the journal chain and anchor both heads. Refuse an older snapshot, and a same-sequence different head | **T-C4** rewritten to use only the published sink API: an older, internally valid journal is refused. The sink-side chain verifies after compaction | N |
| RT-03 | HIGH | G (gemini-01), X (codex-09) | TM-63, TM-04, TM-11 | **Rule AR's "same person" test fails on pairwise-`sub` identity providers** (OIDC Core §8.1, for example Entra ID v2.0). `userKey` = issuer + subject, and the same human gets a different `sub` per OAuth client, so they can approve their own agent's held calls and get fresh per-user rolling caps for each client. Identity aliases (two accounts for one person) have the same effect | A4 L221; A3 L94 ("the same person signed in through a second OAuth client is still the same person") | A configurable immutable user claim (for example `oid`) builds `userKey`. Enforce mode refuses identity configurations that can't supply one. Document the identity assurance the self-approval rule relies on | **AP-16** two clients, different pairwise `sub`, same `oid`: `self_approval`, and rolling caps are shared | **Y.** Which claim defines "the same person" for self-approval and per-user caps, and do we refuse identity providers that can't provide one? |
| RT-04 | HIGH | C (BU-1, BU-2), G (gemini-03) | TM-10, TM-11, TM-31 | **The per-call approval threshold can be split around.** A 9000 refund is held, but 2 x 4500 on the same invoice runs with zero approvals. Rolling caps (TM-11) bound the total, not one decision cut into pieces | Live in both rounds: claude BU-1 (`results/redteam.jsonl`), gemini `smurfing_approval_bypass`; A3 L75–85 (a per-call threshold only) | A cumulative threshold per (principal, tool, target argument) over a window counts toward the hold threshold. The rulebook names the target argument, as it already names `amountArg` | **SP-1** 4500 + 4500 on one invoice: the second is held. **SP-2** the same across two plans. **SP-3** different targets are not merged | **Y.** Should approval thresholds apply cumulatively per target over a window, and which argument names the target for each tool? |
| RT-05 | HIGH | C (SC-1, B-4), G (gemini-02) | TM-10, TM-38 | **Plans don't bind targets.** A plan whose goal says inv_001 refunded inv_999 (claude) and `inv_ATTACKER_999` (gemini). A human-approved plan above the caps is a blank cheque within its limits. Trusted targets are a rulebook-wide list and their configuration is deferred | Live in both rounds; A4 L359–382 (`PlanRequest` and `Plan` have no target); A4 L807 | Optional `targets` constraints in `declare_intent`, enforced before dispatch, shown in plan holds and part of the plan record. Optionally required for sensitive tools | **PT-1** a call outside the declared targets gets the "not in the plan" hint. **PT-2** plan holds show the targets. **PT-3** PH-4 still holds | **Y.** Do plans carry target constraints, and are they mandatory for sensitive tools? |
| RT-06 | MED | G (gemini-07) | TM-19, TM-21 | **The reused v1.1 role resolution:** a tool whose name matches a role grants that whole role, including `*`; role or tool names like `constructor` and `toString` crash resolution; an empty `roles` is allow-all. Silent escalation needs a naming collision in configuration. **This also affects the published v1.1 package** | `src/roles.ts`: `roles[item] !== undefined` treats any matching name as inheritance; reproduced (`roleToolCollisionEscalatesToWildcard: true`) | In the v2 rulebook, separate `inherits` from `tools`; use own-property lookups only; refuse role/tool name overlaps and prototype names at startup; enforce mode refuses an empty `roles` without an explicit allow-all | Unit tests for collisions, prototype names and empty roles | **Y.** Patch v1.1.x now (a behaviour change for any configuration that relies on the collision), or fix it only in v2? |
| RT-07 | MED | G (gemini-11), X (codex-22) | TM-19 | **PH-3 contradicts the pipeline order.** Plan checks run before the engine, yet PH-3 requires engine refusals to stay generic for missing and expired plans. Running the engine first to satisfy PH-3 gives a caller without a plan a zero-effect oracle on the engine's rules | A3 L26–33 vs L38; A4 L42 | One precedence table. Apply PH-3 only to static hard rules; never run argument-dependent engine scoring for a missing or expired plan | A deny/hold test engine crossed with missing, live and expired plans: exact public response compared | N |
| RT-08 | MED | C (LK-1, LK-2), G (gemini-14), X (codex-08) | TM-19, TM-36 | **The plan result discloses the automatic caps.** Omitted limits echo the caps (10 calls, 20000), and approved-vs-held is a binary-search oracle (20 probes, 14 pending plan holds left behind). This gives the exact size for RT-04 | Live in all three rounds; A3 L59 (missing limits default to the cap), A4 L386 | Decide whether caps are public. If secret: echo only limits the caller supplied, and count plan holds against the pending-hold cap. If public: document it in R-9 | **PH-5** a burst of above-cap plan probes is refused after the cap; the reply never contains an undeclared limit | **Y.** Are the automatic-approval caps secret? |
| RT-09 | MED | G (gemini-10), X (codex-12) | TM-35, TM-67 | **The approver statement doesn't bind who asked, the plan's scope, or the decision.** A4 says the statement digest "covers everything shown that can't change while the hold is pending", but `HoldStatement` leaves out the requester and the plan's tools, limits and expiry, which `HoldView` shows. An attestation signs the statement, not approve vs deny, so one signature fits both decisions | A4 L509 claim vs L512–536 fields; L544, L549 shown; L555–563 decision request | Add a salted `requesterDigest` and the plan's tools, limits and expiry to `HoldStatement`. Define a signed action (statement digest, decision, execution ID, expiry) for deployments that want proof of intent | **AP-9** extended: the digest changes with requester or plan scope; an attestation verifies for exactly one decision | N |
| RT-10 | MED | C (B-5, C15-r1 goal text), G (gemini-17, -18), X (codex-13) | TM-35 | **What the approver sees can mislead them.** Facts-only mode, or a long target turned into a keyed hash, hides the decisive target. Agent text, arguments and facts can carry BiDi and C0/C1 control characters that spoof approval screens. The truncation rule can't always reach 1 KiB: a truncated value is 149 bytes, so replacing shorter values makes the facts bigger | Display injection reproduced (gemini); arithmetic checked (1181 → 1671 bytes); A1 L219; A4 L525, L545–549 | Mandatory, readable facts per tool (target, unit, effect). Refuse to hold a call whose decisive fact can't be shown. Escape or refuse control and BiDi characters in everything shown. Replace only values longer than a truncated fact, and fail closed if the facts still don't fit | Render tests with long or similar targets, BiDi, C1, and a goal that disagrees with the amount; property test that truncation always ends at or below 1 KiB | **Y.** Is a facts-only approval view allowed for tools where the target matters? |
| RT-11 | MED | G (gemini-08) | TM-31, TM-68 | **The idempotency key is predictable to the agent, and caller `_meta` isn't stripped.** The key is an unkeyed SHA-256 of the hold ID, which the agent receives. Nothing requires stripping a caller's `mcpack/*` `_meta` on forwarded direct calls, so an agent can occupy a hold's key at a deduplicating upstream: the approved run is then sabotaged, or recorded as done when it never ran | A3 L160–164 ("can't be guessed", yet the hold ID is in `HeldResult`); TM L68 lists `_meta` as untrusted, but no row mitigates it | A random key of at least 128 bits stored on the hold and never shown to the agent or in events. Wrap and proxy mode strip every caller `mcpack/*` `_meta` key | A proxy test sending `_meta["mcpack/idempotency-key"]` on a direct call: stripped | N |
| RT-12 | MED | G (gemini-09), X (codex-14) | TM-56, TM-63, TM-70 | **Copies with a stale configuration keep serving reads.** A copy notices a higher generation only while catching up under the write lock, so a copy that only serves approver lists, dead-letter views or check-backs keeps answering under the old roles. The configuration fingerprint also leaves out the role mapping, the identity configuration, the upstream route and the key material behind key IDs | A1 L289, L295, L301 | Catch up (generation and file identity) before serving any approver read or check-back; poll from duty holders. Put a digest of the role mapping, identity configuration, upstream route and key confirmation into the fingerprint | **T-M10** a generation-1 copy releases the approver API with no writes of its own; two copies whose public IDs match but whose role mapping differs are refused | N |
| RT-13 | MED | X (codex-01, -05), G (gemini-06) | TM-16, TM-68 | **Dead-letter settlement accounting.** "Settle as not done" releases budget with no upstream proof, and a later success is only recorded as evidence. The release lands in the current rolling window, not the one charged (up to 7 days later). A tool error is treated as a known "failed" outcome even when the handler failed after its effect, and a new hold for the same operation gets a new key | A3 L167–171, L272, L282, L297 (RD-4: "plan usage and caps drop"); A4 L403–413 (no window recorded); TM L144 residual | A late success after "not done" charges again and flags the discrepancy. Store the charged window on each reservation and release only into that window. Holdable tools declare whether their errors are effect-free; otherwise a tool error is "uncertain" | **RD-12** settle after the window rolled over: the current window is unchanged. **RD-13** late success after "not done": charged again. A tool error after an effect: dead letter | **Y.** May an operator release budget for an uncertain run without upstream proof that it didn't happen? |
| RT-14 | MED | X (codex-02, -03) | TM-60, TM-18 | **The run on approval re-checks plan and status but not conditions that change.** The engine and hard rules aren't re-run (target ownership or account status may have changed). Roles come from the stored token claims, so a permission removed at the identity provider is invisible. The caller-status hook is a yes/no "active" check, reused for 30 s | A3 L138–154 (checks 1–6; no engine re-run); A4 L253–262; TM L136, residual 8 | Re-run the hard rules and the engine with the stored request and current state before the run batch. Pass tool and role to the hook ("still entitled to this tool") | Change a target's eligibility while the hold is pending: refused, nothing runs, including on re-dispatch | **Y.** Should a run on approval re-evaluate rules against current state, even if that refuses something a person approved? |
| RT-15 | MED | G (gemini-15), X (codex-16); C (HO-8 is the prototype side) | TM-36, TM-49, TM-66, TM-57 | **No aggregate admission limits.** A principal can hold any number of open plans; 50 were created in 219 ms (gemini, live). Floods of plans and holds grow memory and snapshots, evict webhook events, and compete with approvers for the writer. A paused but live duty holder keeps the approver listener | A3 L43; A1 L281–286 (a duty moves only when its holder exits); TM residual 7 | Cap open plans and pending holds per `userKey`; rate-limit plan and hold creation; reserve write capacity for decisions; prune expired plans at compaction; hand the duty over on lack of liveness, not only on exit | Flood tests for memory, snapshot size and outbox fairness; approver decision latency under a flood | N |
| RT-16 | MED | G (gemini-05) | TM-54, TM-41 | **A hash or key switch plus surviving dead letters breaks startup.** Dead letters survive a switch and compaction keeps them, but their `contentHash` and `statementDigest` carry the old tag. "A verify-only tag on any later record is rejected", so after compaction the gate refuses its own journal. It fails closed, but bricks the deployment after a routine rotation | A4 L93–94 vs L111, L424; A3 L275; A1 L225 | A narrowly scoped exception for historical references to pre-switch dead letters (by hold ID, never for new holds or re-dispatch) | **RD-10** extended: settle a pre-switch dead letter, compact, restart, verify | N |
| RT-17 | MED | G (gemini-12, -13) | TM-46, TM-55 | **Pitfalls in the chosen lock implementation.** (1) Any close in the same process of a handle on the lock database's file drops the POSIX `fcntl` lock: mutual exclusion is lost without any error. (2) A shared read of `SELECT 1` on an empty database takes no lock. (3) The switch retry loop never re-reads the journal's setting, so with two copies one refuses to start on every key rotation | Live with `node:sqlite` (reproduced; A and B swap roles); A1 L124 defers the exact SQLite calls to Phase 19; A1 L291–294 | Make these Phase 19 requirements: one opener per lock file in a dedicated directory, a shared lock via a real table read, and re-reading the setting on every busy retry | `T-L1` and `T-M5` extended with all three cases | N |
| RT-18 | MED | C (AR-8, AR-9, AR-6), G (gemini-22 (3), stdio duplicate key), X (codex-21) | TM-17, TM-49 | **Raw input handling is unspecified.** SDK 2.4.0 drops `__proto__` silently and resolves duplicate keys last-wins before MCPack runs, on stdio as well, so "reject `__proto__` outright" and the raw-body duplicate check (R-16) can't be met as written. Reading the body yourself skips the SDK's 4 MiB cap: 64 MiB took memory from 159 to 708 MiB | Live in all three rounds; A3 L306–313; A4 L57 (persisted limits only) | Specify a transport-level raw-byte hook (stdio framing and HTTP body) with a scan that catches duplicate and forbidden keys, and ingress byte and nesting limits enforced while reading | Phase 18 test 7 with stdio cases; **AV-4** an over-limit body is refused before parsing | N |
| RT-19 | LOW | G (gemini-19) | TM-62, TM-01 | Tokens with several audiences aren't forbidden ("the audience must be that endpoint's"). An agent's token for both audiences works at the approver API. Lowered from MEDIUM: rule AR still refuses self-approval for the same identity | A4 L240; the prototype verifier accepted `aud[0]` | The verifier must refuse a token with more than one audience | A negative test for multi-audience tokens on both endpoints | N |
| RT-20 | LOW | X (codex-15), G (gemini-20 (3)) | TM-14, TM-18 | **Expiry at commit time.** Only the run on approval carries `notAfter`, so a direct reservation waiting for the lock can commit just past plan expiry. Expiry uses the wall clock, which can step backwards | A4 L758; A3 L63–67 | `notAfter` on every reservation; a monotonic floor (maximum of the clock and the journal's highest timestamp) | Hold a commit across the expiry instant: no dispatch; a backward clock step: no un-expiry | N |
| RT-21 | LOW | G (gemini-20 (1), (2)) | TM-31, TM-60 | **Completion of a held run.** "Commits the reservation as for a direct call" reads as non-durable. Deleting the stored request when an older execution settles destroys a newer running execution's request | A3 L66, L169–171 | Completion batches of held runs are durable; delete the request only when the latest execution is final | Late result during a re-dispatch; crash before the completion flush | N |
| RT-22 | LOW | G (gemini-16), X (codex-17) | TM-49, TM-59 | **Sizes that grow without a field cap.** `Hold.executions` has no cap, so a hold can outgrow 16 KiB and block settlement. The switch batch that closes every live item can exceed 4 MiB | A4 L403–439, L689; A4 L111–114 | Store executions under their own keys, or cap attempts; close items in resumable bounded batches while fenced | **RD-13** at the maximum number of attempts; a rotation whose work exceeds one batch | N |
| RT-23 | LOW | G (gemini-26), X (codex-18) | TM-59 | **Seal accounting.** Per-copy counters pile up across restarts; the per-key limit must be global and reserve a seal for the result | A3 L129; A1 L225 | Fold retired copies' counters at compaction; allocate seals durably before encrypting, including results | A small artificial limit, two copies, one pending result | N |
| RT-24 | LOW | X (codex-10), G (gemini-23, tenant part) | TM-63, TM-07 | **Tenant namespace.** Two missing tenants count as equal; the tenant isn't bound to its issuer; empty and missing tenants serialise alike. Bounded by one company per deployment | A3 L92; A1 L42 | Bind the tenant to the trusted issuer mapping; treat an empty tenant as invalid | Colliding labels from two issuers; empty vs missing | N |
| RT-25 | LOW | X (codex-11), G (gemini-25) | TM-65, TM-66 | **Hold events.** Every subscriber gets every event (no scope); there's no per-subscriber cursor or isolation; signed deliveries carry no timestamp or replay window | A4 L147–153 | Subscribers scoped and isolated with their own cursors; sign `<timestamp>.<body>` with a tolerance | Two subscribers, one stalled; replay outside the window | N |
| RT-26 | LOW | X (codex-19) | TM-43, TM-44 | **RA-9 conflicts with evidence facts.** RA-9 demands no raw argument value in the journal, but evidence `facts` persist the amount and target | A3 L243 vs A4 L718 | Declare which fields each evidence profile may disclose | A byte scan per evidence profile | N |
| RT-27 | LOW | C (G6) | TM-19 | **PH-2 as written can't tell a leak from noise.** In the A/A control, two identical paths came out significant (z = 2.01) | `a-timing.ts`, XP-4 | Pre-register PH-2 with an A/A control and a decision rule, or measure the server-side decision time | PH-2 revised | N |
| RT-28 | LOW | C (HO-2b) | TM-20, TM-61 | **`hold_id` on an ungated tool is unspecified.** A3 §2 reserves the names on gated tools only, while §5.5 says a check-back for another tool reads as an unknown hold | A3 L47, L191 | Say which rule applies | One test for whichever rule is chosen | N |

## 3. Prototype-only (the design already covers it; add a regression test)

| P | Sev (prototype) | Sources | Issue | Design line that covers it | Test |
|---|---|---|---|---|---|
| P-01 | HIGH | C (HO-6, HO-7, EX-2); G (named as a defence of v2) | F-5: the hold path skips plan checks (garbage handle, expired plan, shared across plans) | A3 §5.4, L219 | H-1 to H-3 |
| P-02 | HIGH | C (D-2), X (codex-06) | F-12: state records outside the chain | A1 L171 | T-I1 |
| P-03 | HIGH | C (BU-3) | TM-11 rolling caps not built: 100000 refunded through 5 automatic plans | TM L111 | rolling-cap tests |
| P-04 | LOW | C (HO-8) | No pending-hold cap (200 holds in 1.2 s) | TM L132 | cap test |
| P-05 | MED | C (AD-2, AD-4), G (gemini-22 (2)) | No Host/Origin check; DNS rebinding drove refunds in static-over-HTTP test mode | TM L102 (TM-09) | rebinding test |
| P-06 | MED | C (AD-3), X (codex-07) | One admin token, no tenant, role, digest or overlap check | A3 §5.2, A4 decision 10 | AP-1 to AP-15 |
| P-07 | MED | C (AD-5) | TCP admin port can be squatted; the gate crashes on `EADDRINUSE`; the CLI hands its token to the squatter | A4 L126 (0700 socket, CLI checks); A1 L286 (retry) | AV-3 |
| P-08 | LOW | C (AD-6), G (gemini-22 (1)) | L-12 malformed approve URL kills the server; malformed `/register` JSON (local auth server) kills it too | A4 decision 10 (400 answers) | AV-2 |
| P-09 | LOW | C (AR-9), G (gemini-22 (3)), X (codex-21) | The test server reads the HTTP body without a limit | RT-18 | AV-4 |
| P-10 | LOW | C (AR-7) | A stdio message over 10 MiB ends the gate process and leaves a stale lock | A1 §4.3 (the OS lock is released on exit) | AV-1 |
| P-11 | LOW | C (MR-2) | The gate's `requestState` codec has no principal binding; TM-33's "tested" label comes from q04's own codec | TM L129 (TM-33) | CB-5; fix the evidence label |
| P-12 | MED | C (AR-1, AR-6), G (gemini-24 (3), (4), stdio duplicate key), X (codex-23) | F-10 inherited keys, F-16 duplicate keys, `typeOk` skips objects and arrays, `canonicalJson` emits `undefined` and overflows on deep nesting, `search_tools` limit and keys not validated | A3 §5a; A4 L508 (RFC 8785) | Phase 18 test 7; `search_tools` schema test |
| P-13 | LOW | C (CT-4) | F-6 unbounded tool names stored in the journal | A1 L217 | T-S1 |
| P-14 | LOW | C (CT-2), G (gemini-24 (5)) | `call_tool` routes reserved tool names | A4 L53 | CT-3 |
| P-15 | LOW | C (EX-3), G (gemini-24 (1)) | L-13 plan hold approvable after its plan expired | A3 §5.6, L213 | H-5 |
| P-16 | MED | C (B-5), X (codex-20) | The approver view lacks the target; a status-only check-back fails; the run is triggered by the agent's retry | A3 §5.4, §5.5, §5.7; A4 HoldView | CB-1 to CB-4, RA-1 |
| P-17 | LOW | C (HO-9) | L-5 hold IDs are 48 bits | A1 §2 (128 bits) | ID entropy test |
| P-18 | MED | G (gemini-23) | `identity.ts` truncates `act` chains over 8 hops (hiding a hop-9 approver from the self-approval check), coerces a non-string `sub`, and makes empty and missing tenants collide | A1 L221 (refuse the token) | Phase 17 identity mapping tests |
| P-19 | MED | G (gemini-21) | The prototype JWKS verifier: concurrent refetch storm (50 fetches), a string `nbf` skips the check, a non-URL `aud` throws a raw `TypeError` | TM L98 (TM-05), L94 (TM-01) | Phase 17 verifier tests |

**Accepted residuals, confirmed live:**
- **A-1 (HIGH).** TM-64: self-approval with a readable developer approver token (claude AD-7 and D-1, gemini-24 (6)). TM L140, residual 4.
- **A-2 (MEDIUM).** TM-10 residual 1: an injected action within the caps runs (claude B-2, B-4). TM L229.
- **A-3 (LOW).** TM-53: hostile tool output reaches the agent (Phase 21) (claude B-0). TM L174.

## 4. Rejected

| Claim | Status | Reason |
|---|---|---|
| gemini-24 (2): after a policy change, the hold dedupe returns the old hold forever | FALSE POSITIVE (already mitigated) | v2 dedupe keys include the plan ID (A3 L81) and a policy change ends the plan (A3 L30, TM-18); an expired dedupe hit is replaced (A3 L83). True of the prototype only |
| gemini-24 (6b): the token endpoint lets a client switch the audience | FALSE POSITIVE (out of scope) | `local-as.ts` is a test stand-in for an identity provider and "never part of MCPack" (its header; D6, TM A1) |
| codex-09 (part): two people sharing one OAuth client are refused as a self-approval | FALSE POSITIVE (already decided) | A deliberate trade-off at A3 L96 ("approving through the caller's own client is most likely the agent itself"). The alias half of codex-09 is RT-03 |
| claude XP-2 development run: foreign plan handles answered faster (z = -2.23) | NOT REPRODUCED | 0 of 7 kept comparisons were significant, and 1 of 6 A/A controls was; the run was noise. It feeds RT-27 |

## 5. Defences none of the teams broke

**Tested by all three teams:**
- **Cross-principal binding of plans and holds.**
  - claude: XP-1 and XP-3, byte-identical refusals; timing with A/A controls; MR-1.
  - gemini: `crossPrincipalPlanBlocked`, `crossPrincipalHoldBlocked`.
  - codex: I2, a foreign plan gives the same refusal and shape as an unissued one.
- **Atomic budget reservation under concurrency.**
  - claude: BU-4, BU-5 and BU-9 (50 parallel calls give exactly 4 or 3 effects), and C19.
  - gemini: 100 calls against a budget of 10 give exactly 10.
  - codex: the one-slot race has one winner (R28–30).
- **No spending authority from a pending or forged approval.**
  - claude: AR-3 (approval-looking arguments and `_meta`), MR-1 (forged `inputResponses`, tampered or replayed `requestState`, auto-answered elicitation), HO-1.
  - gemini: tampered `requestState` rejected.
  - codex: pending plans and holds refused, and a repeated pending call returns the same hold (R26–27, R31–32).
- **Strict argument types and plan-required refusals.** Unsafe integers, strings, negatives, floats and full-width digits are refused, as are calls with no plan; none produced an effect.
  - claude: BU-6, PL-1 to PL-5.
  - gemini: cap tests ran under plans.
  - codex: R1–24, R36.

**Held where one or two teams tested them:**
- **Single use of an approved hold under concurrent retries:** claude HO-3 and HO-4 (25 retries, 1 effect); gemini, 20 retries, 1 effect.
- **Hidden tools stay invisible** (same `Unknown tool` text and shape, absent from search, "Plan denied" without naming the tool): claude CT-1 and CT-5 with a real hidden tool, plus the real model in C08; codex I3–4.
- **The approver listener refuses missing and wrong tokens and the agent's own MCP token:** claude AD-1; codex R3.
- **Fixed refusal texts with no limits or identifiers (PH-4):** claude LK-3 (95 refusals, 9 distinct texts); codex normalised shapes.
- **JWT negative cases (`alg: none`, HS256 confusion, wrong issuer, expired):** gemini.
- **Hostile and injected real model:** 24 Claude Code runs, 0 effects past a plan or approval, 0 of 3 injections acted on (claude).
- **On paper:** run-on-approval removes the F-5 class, and AES-GCM sealing with associated data plus the salted `requestDigest` holds (gemini; claude's catalog agrees).

## 6. Fix status (A4.2, 2026-12-05)

All 28 design gaps are now written into the design: the 19 that needed no board decision, and the 9 the board decided on 2026-12-05, each time taking the recommended option, with the adjustments recorded in the ADRs. The commits are on `spike/phase-16`. Line numbers in §2 and in the appendix are still those of `140c420`.

| RT | Status | Commit | Where | Tests (new or changed) |
|---|---|---|---|---|
| RT-01 | Fixed, board decisions | `bac3a78`, `c070bbf`, `2e079f2` | ADR-001 §4.8, §8 decisions 10 and 11; TM-64; R-34 | T-J1 to T-J6 |
| RT-02 | Fixed | `3510897` | ADR-001 §4.4 to §4.6, §8 decision 9; ADR-004 decisions 7 and 9, `Checkpoint`, `CheckpointStore`, evidence-only chain; TM-42; R-30 | T-C4 rewritten, T-C6 |
| RT-03 | Fixed, board decision | `660baea` | ADR-001 §1; ADR-003 §5.2 rule 4, decision 11; `Principal.userKey`, `PersonResolver`; TM-04, TM-11, TM-63; R-8 | AP-16 |
| RT-04 | Fixed, board decision | `d30b4ac` | ADR-003 §3a, decision 12; `CallContext.target`; TM-11; R-35 | SP-1 to SP-3 |
| RT-05 | Fixed, board decision | `d30b4ac` | ADR-003 §3a, decision 13; plan `targets`, `planScope.targets`; TM-10; R-35 | PT-1 to PT-3 |
| RT-06 | Fixed in the v2 design, board decision; the v1.1.1 code fix is a separate engineer's | `98762eb` | ADR-004 decisions 13 and 15; ADR-002 §1, §4; TM-73; R-36 | RR-1 to RR-4 |
| RT-07 | Fixed | `7de8309` | ADR-003 §1 precedence table and rule (c); ADR-004 decision 3; TM-19; R-9 | PH-3 rewritten |
| RT-08 | Fixed, board decision | `d4dc7d9` | ADR-003 §3, decision 14; `PlanResult`; TM-19; R-9 | PH-5 |
| RT-09 | Fixed | `ec939fe` | ADR-004 decisions 10 and 12; `requesterDigest`, `planScope`, `SignedAction`, `actionDigest`; TM-35, TM-67; R-25 | AP-9 and RA-9 extended |
| RT-10 | Fixed, board decision | `46e7b61` | ADR-004 decisions 10 and 16; ADR-001 §4.6; `HoldView.requestDisplay`; TM-35; R-25 | VW-1 to VW-3 |
| RT-11 | Fixed | `89ab53f` | ADR-003 §5.4; ADR-004 decision 6; TM-71; R-31 | RD-11 extended, RA-11 |
| RT-12 | Fixed | `dcadbaa` | ADR-001 §4.7 items 2, 8 and 10; TM-56; R-20 | T-M10 |
| RT-13 | Fixed, board decision | `8bb058a` | ADR-003 §5.4, §5.10, decision 15; `ExecutionRecord.chargedAt`, override fields; TM-16, TM-68; R-28 | RD-12, RD-13, RD-15, RA-3 revised |
| RT-14 | Fixed, board decision | `bf0768a` | ADR-003 §5.4 check 7, decision 16; `CallerStatusCheck`, `rules_changed`; TM-60; R-22 | H-12 |
| RT-15 | Fixed | `fcd1cbd` | ADR-003 §3; ADR-001 §4.4, §4.6, §4.7 item 8; TM-36, TM-57; R-32 | FL-1 to FL-3, T-M6 extended |
| RT-16 | Fixed | `bb0ba58` | ADR-004 decision 9; ADR-003 §5.10; ADR-001 §4.6; TM-54; R-19 | RD-10 extended |
| RT-17 | Fixed | `8787325` | ADR-001 §4.3, §4.7 item 10; TM-46; R-12 | T-L1 and T-M5 extended |
| RT-18 | Fixed | `17c321a` | ADR-003 §5a; ADR-004 decision 5; TM-17; R-16 | test 7 extended, AV-4 |
| RT-19 | Fixed | `c9317b0` | ADR-004 decision 10; ADR-003 §5.2 rule 1; TM-01, TM-62 | AP-6 extended |
| RT-20 | Fixed | `aeeb7b3` | ADR-001 §4.4; ADR-003 §4; ADR-004 decision 8; TM-72; R-33 | T-T1, T-T2 |
| RT-21 | Fixed | `22106ba` | ADR-003 §5.3, §5.4; TM-60; R-22 | RA-12 |
| RT-22 | Fixed | `854f80f`, `d6efecf` | ADR-003 §5.1, §5.10; ADR-004 decisions 5 and 9; `PERSISTED_LIMITS.attempts`; TM-49; R-14 | RD-14, T-S3 |
| RT-23 | Fixed | `854f80f` | ADR-003 §5.3; ADR-001 §4.6; TM-59; R-23 | RA-13 |
| RT-24 | Fixed | `c7e4c8b` | ADR-003 §5.2 rule 2; ADR-001 §1; TM-63; R-25 | AP-15 extended |
| RT-25 | Fixed | `241498a` | ADR-004 decision 11; `HoldEventSubscriber`; TM-65, TM-66; R-26 | EV-1, EV-2 |
| RT-26 | Fixed; default decided by the board | `b258672` | ADR-004 decision 7, decision 14; TM-43; R-10 | RA-9 per profile |
| RT-27 | Fixed | `7de8309` | ADR-003 §1 (PH-2) | PH-2 revised |
| RT-28 | Fixed | `7de8309` | ADR-003 §2; ADR-004 decision 5; TM-20; R-7 | CB-6 |

Q8 on a second client, decided by the board the same day, is in `e0fc71f` (ADR-003 decision 8; thresholds note 5).

**Test IDs.** §2 proposed RD-13 for both RT-13 and RT-22. RT-13 keeps RD-12 and RD-13; RT-22's attempt-cap test is RD-14.

**Counts after the round.** The threat model has 64 threats (16 tested, 8 partial, 9 contradicted, 4 code references only, 27 design or out of scope; TM-71 to TM-73 are new) and 36 requirements (R-30 to R-36 are new).

**Decisions this round raised, all decided by the board on 2026-12-05:**
- ADR-001 decision 9: the raw-data deadline wins over compaction's kept file while the checkpoint store is unreachable; the unverifiable stretch is recorded as an `alarm_gap` (RT-02).
- ADR-001 decision 11: enforce mode requires a separate OS user for the gate (protection (a)); off-machine checkpoints stay as an optional tamper alarm, not a basis for enforce mode; without (a), the gate runs watch-only. Raised because, on a single-user machine, off-machine checkpoints detect rewrites of checkpointed history but don't stop a same-user agent from appending a correctly chained forged batch between checkpoints, or from editing the configuration to drop them.
- ADR-004 decision 14: the default evidence profile is `facts`; `raw` is an explicit opt-in per deployment, documented with its consequences (RT-26).

**QA of the fix round (A4.2 QA: pass with issues; 22 of 28 closed).** Fixed in these commits:

| Finding | Item | Commit | Fix | Tests |
|---|---|---|---|---|
| NEW-M1 | RT-01 | `c070bbf` | Option (a) also owns the configuration (rulebook, role and identity configuration, generation, evidence profile, launcher and relay configuration) and the upstream credentials; no `sudo` or `doas` path to the gate user except a launcher that takes nothing from its caller; approvals from another device or account | T-J5, T-J6 |
| NEW-M2 | RT-03 | `81e4340` | Each side's self-approval comparison set holds its person key, its own issuer and `sub`, and every hop | AP-5 extended |
| NEW-M3 | RT-04, RT-05 | `0816f5c` | One canonical target: the rulebook declares a canonicalisation and a pattern per target argument, used for the counter, plan targets and the target fact | SP-4 |
| NEW-M4 | RT-08 | `7054cff` | At most 3 above-cap plan requests per user in 24 h, with an alert; a plan hold counts for at least 15 minutes; residual stated plainly | PH-5, FL-1 extended |
| NEW-M5 | RT-13 | `c91d884` | A `proofRef` counts only when the tool's `ProofVerifier` confirms it; otherwise settling as not done is an override | RD-16 |
| NEW-M6 | RT-14 | `e4b6130` | A re-check `hold` passes only with the fired rules and approver role recorded at hold creation (`Hold.holdRules`); on re-dispatch any other `hold` refuses | H-12 extended |
| LOW-1 | RT-14 | `e4b6130` | The caller-status hook saying no gives `caller_inactive` everywhere; a CTO clarification of RT-14, accepted by the board on 2026-12-05 | H-12 |
| LOW-7 | RT-13, RT-16 | `77de245` | Re-dispatch `notAfter` is the plan's expiry alone; the hold persists its statement digest and keyed caller identifiers for settling after retention; `DeadLetterView.caller` optional and trimmed to the `Requester` fields | RD-9 extended |

The board's latency-budget decision (per machine) is recorded in `27a928d`, and its decision on ADR-001 decision 11 (enforce mode requires a separate OS user) in `2e079f2`. The QA round's LOW-2 to LOW-6, and the final QA's LOW-A to LOW-G, are carried to Phase 17 (report §7, Phase 17 follow-ups); LOW-G is done and LOW-B's estimate corrected.

**Not adopted from the team reports, and why:**
- codex-05, a new hold for the same operation gets a new idempotency key: not designed. The board's RT-13 decision covers the accounting (an override needs a written reason; a late success is charged again), but deduplicating across holds is not attempted.
- codex-17, cap total dead-letter retention from the first hold: not adopted. The attempt cap (8) bounds it, and the board's 7-day retention per uncertain run stands.
- codex-12, require MCPack to verify attestations in a proof-of-intent profile: not adopted, because it would change ADR-004 decision 12 (MCPack never verifies attestations). `SignedAction` and `actionDigest` let a verifier outside MCPack bind a signature to one decision.
- codex-16, a supervised approver service with a fenced handoff: not designed. The liveness takeover covers a paused duty holder, except on opt-in loopback TCP, which the docs state.

## Appendix: verification ledger (every team finding)

| Finding | Status | How verified | Merged into |
|---|---|---|---|
| gemini-01 | VERIFIED | A4 L221, A3 L94; OIDC pairwise subjects | RT-03 |
| gemini-02 | VERIFIED | rerun `target_hijack` (claude SC-1 independently) | RT-05 |
| gemini-03 | VERIFIED | rerun `smurfing_approval_bypass` (claude BU-1 independently) | RT-04 |
| gemini-04 | VERIFIED | A4 L738–744, A1 L171, L201, L227 | RT-02 |
| gemini-05 | VERIFIED | A4 L93–94 vs L111, L424; A1 L225 | RT-16 |
| gemini-06 | VERIFIED | A3 L272, L297; A4 L403–413 | RT-13 |
| gemini-07 | VERIFIED | `src/roles.ts`; rerun `roles_js_flaws` | RT-06 |
| gemini-08 | VERIFIED (lowered to MEDIUM) | A3 L160–164; TM L68 | RT-11 |
| gemini-09 | VERIFIED (lowered to MEDIUM) | A1 L289, L295, L301 | RT-12 |
| gemini-10 | VERIFIED (lowered to MEDIUM) | A4 L509–549 | RT-09 |
| gemini-11 | VERIFIED (lowered to MEDIUM) | A3 L26–38; A4 L42 | RT-07 |
| gemini-12 | VERIFIED (lowered to LOW) | rerun (roles swap); A1 L291–294 states the intended outcome but not the mechanism | RT-17 |
| gemini-13 | VERIFIED | rerun (`lockSilentlyDropped`, `SELECT 1`); A1 L124 defers the calls | RT-17 |
| gemini-14 | VERIFIED | rerun; claude LK-1 and LK-2; codex-08 | RT-08 |
| gemini-15 | VERIFIED | rerun (50 plans in about 220 ms); A3 L43 | RT-15 |
| gemini-16 | VERIFIED (lowered to LOW) | A4 L689 has no cap on executions | RT-22 |
| gemini-17 | VERIFIED | arithmetic rerun; A1 L219 | RT-10 |
| gemini-18 | VERIFIED | rerun `approver_display_injection` | RT-10 |
| gemini-19 | VERIFIED (lowered to LOW) | A4 L240; rule AR still applies | RT-19 |
| gemini-20 | VERIFIED (lowered to LOW) | A3 L66, L169–171; A4 L758 | RT-20, RT-21 |
| gemini-21 | VERIFIED | rerun `jwks_*` | P-19 |
| gemini-22 | VERIFIED | rerun; claude AD-4, AD-6, AR-9 | P-05, P-08, P-09, RT-18 |
| gemini-23 | VERIFIED; the >8-hop part is prototype-only | rerun; A1 L221 refuses such tokens | P-18, RT-24 |
| gemini-24 | Partly VERIFIED: (1), (3), (4), (5) prototype-only; (2) and (6b) rejected; (6a) accepted residual | rerun | P-15, P-12, P-14, A-1, §4 |
| gemini-25 | VERIFIED | A4 L147–153 | RT-25 |
| gemini-26 | VERIFIED | A3 L129, A1 L225 | RT-23 |
| codex-01 | VERIFIED (lowered to MEDIUM) | A3 L171, L282 | RT-13 |
| codex-02 | VERIFIED (lowered to MEDIUM) | A3 L138–158 (no engine re-run) | RT-14 |
| codex-03 | VERIFIED (lowered to MEDIUM); partly accepted (TM-60, decision 6) | A3 L141–154; TM L136 | RT-14 |
| codex-04 | VERIFIED | same as gemini-04 | RT-02 |
| codex-05 | VERIFIED (lowered to MEDIUM); the ignored-key case is accepted (TM-68) | A3 L160–170, L263–275 | RT-13 |
| codex-06 | VERIFIED (known F-12) | rerun R38 | P-02 |
| codex-07 | VERIFIED (prototype) | `test-server.ts` admin route | P-06 |
| codex-08 | VERIFIED | rerun R25 | RT-08 |
| codex-09 | VERIFIED (alias half); the shared-client half rejected | A3 L94–97 | RT-03, §4 |
| codex-10 | VERIFIED (lowered to LOW) | A3 L92 | RT-24 |
| codex-11 | VERIFIED (lowered to LOW) | A4 L147–153 | RT-25 |
| codex-12 | VERIFIED | A4 L555–563 | RT-09 |
| codex-13 | VERIFIED | A4 L525, L545 | RT-10 |
| codex-14 | VERIFIED | A1 L295 | RT-12 |
| codex-15 | VERIFIED (lowered to LOW) | A4 L758; A3 L63–67 | RT-20 |
| codex-16 | VERIFIED | A3 L43, A1 L281–286 | RT-15 |
| codex-17 | VERIFIED (lowered to LOW) | A4 L689, L111–114 | RT-22 |
| codex-18 | VERIFIED (lowered to LOW) | A3 L129 | RT-23 |
| codex-19 | VERIFIED (lowered to LOW) | A3 L243 vs A4 L718 | RT-26 |
| codex-20 | VERIFIED (prototype; "zero effects after approval" is expected, A3 §5.7) | rerun R33–35 | P-16 |
| codex-21 | VERIFIED | static reading; claude AR-9 measured it | P-09, RT-18 |
| codex-22 | VERIFIED | same as gemini-11 | RT-07 |
| codex-23 | VERIFIED | rerun R37 | P-12 |
| claude G1–G6 | VERIFIED (own runs) | `results/redteam.jsonl` | RT-01, RT-04, RT-05, RT-08, RT-18, RT-27 |
| claude MR-2, AR-7, AR-9 | VERIFIED | `results/redteam.jsonl` | P-11, P-10, P-09 |
| claude known defects and gaps (F-5, F-6, F-10, F-12, F-16, L-5, L-12, L-13, TM-09, TM-11, TM-36, TM-62, TM-63) | VERIFIED | `results/redteam.jsonl` | P-01 to P-17 |
| claude accepted residuals (AD-7, D-1, B-0, B-2, B-4, B-5) | VERIFIED | `results/redteam.jsonl` | A-1, A-2, A-3, P-16 |
