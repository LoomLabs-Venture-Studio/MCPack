# Phase 21: Response hook and watch-only mode - Context

**Gathered:** 2026-12-13
**Status:** Draft for the board. Q1 to Q14 below are open. Next: the board's answers, then `21-CONTRACTS-DRAFT.md` (plan 21-01), then the PLAN.md files.
**Source:** `21-RESEARCH.md` (this folder), `20-PHASE-GATE.md` ("Phase 21 carry list", the Phase 22 list), `docs/contracts.md` (ADR-004 v1, sections 0.4, 3, 9.1, 9.3, 14), ADR-001 section 4.8 and decisions 10 and 11, ADR-002, ADR-003, REQUIREMENTS (R-34, FU-14, FU-15), STATE.md, `MCP-TASKS-FOR-HOLDS.md`, and the code at `main` a58cc87.

**How to read the labels.** Decisions here are **D-21-01** onward; D-20-nn and earlier are earlier phases'. "Carry n" is item n of `20-PHASE-GATE.md`'s Phase 21 carry list. Section numbers (`RESEARCH 3.3`) point into `21-RESEARCH.md`. Check names T-J4 and so on are ADR-001's tests. Proposed test families: **EN** the enforcement check, **WT** watch mode, **RH** response hook, **SS** session state, **CT** cross-tool, **IV** invariants, **CF** conformance suite v2. Status values: **PROPOSED (CTO)**, a technical choice the CTO can accept; **BOARD**, a choice the board must make (questions below); **Decided (board, date)**.

<domain>
## Phase Boundary

**Goal (ROADMAP.md):** responses can raise the risk of a session, a deployment can run the gate without blocking anything, and enforce mode is available only where the agent can't act as the gate's OS user.

**In scope:**
- Watch-only mode, with the end-to-end example run in it: a full evidence trail, zero calls blocked on risk, role-denied calls still denied, forwarded calls equal to a gate-off run byte for byte, tested separately from the verdicts (SC1).
- The four invariant property tests: scores never decrease, floors hold, hard rules dominate, reach never shrinks (SC2).
- The separate-OS-user start-up check, its fallback to watch mode (log line, metric, writer record), and the docs for the approval channel and the `sudo` condition (SC3; R-34, FU-14, FU-15).
- The response hook (`evaluateResponse`), the per-principal session score, reach, data-class labels and the cross-tool-rules mechanism (REQ-v2-response-hook, REQ-v2-cross-tool-rules).
- The `toolError` flag, the `argHash` decision, the rule IDs for `response` and `watch`, the conformance suite's next version.
- ADR-004 final for 2.0.0 (SC4).
- At the close, with the board's OK: `sameUserCheckReady` becomes `true`.

**Out of scope:** the Phase 22 list (hardening, the migration guide, the release and docs deploy, durable-path performance); after 2.0: cluster mode, direct TLS, named pipes, incremental compaction, carry 30, a configurable hash method, plan revoke, an asynchronous response hook, charging quotas in watch mode.
</domain>

<decisions>
## Implementation Decisions (draft)

| ID | Decision | Status | Source |
|---|---|---|---|
| D-21-01 | **How Phase 21 runs.** Planned by hand in the usual layout (RESEARCH, CONTEXT, PLAN-OUTLINE or the outline in RESEARCH 10, PLAN files, PLAN-CHECK, SUMMARY files); GSD commands are not used. As in Phases 19 and 20: plan branches merge into the phase branch without asking; the phase PR's merge into `main` stops for the board; Slack DM for blockers; the standing stop list (destructive actions, a new dependency, a missed latency limit, a change to signed-off formats or decisions, npm publish). The board is asked to confirm this applies to Phase 21 | PROPOSED (CTO); board to confirm | Phase 19 and 20 precedent |
| D-21-02 | **Scope and carry placement** as in RESEARCH 9: items 1 to 8 placed; the Phase 22 list stays out | PROPOSED (CTO) | `20-PHASE-GATE.md` |
| D-21-03 | **Contracts draft first** (`21-CONTRACTS-DRAFT.md`, plan 21-01, signed by the board, with an independent review before sign-off, as 20-01). It covers every provisional part of v1 section 0.4: `ResultProjection`, `ResponseContext`, `CallContext.session`, the bounds, the watch evidence form, the enforcement report and its metric and log, `FlowDetector`, the `argHash` rule, the suite's added checks and the freeze text | PROPOSED (CTO) | 20-01 precedent |
| D-21-04 | **Configured mode and effective mode.** `config.mode` (`'enforce'` default, or `'watch'`) is the *configured* mode and governs admission: rulebook completeness, keys, no static principal over HTTP, a journal. The *effective* mode governs blocking. A failed enforcement check lowers the effective mode to `'watch'` and never loosens admission. Configured `'watch'` skips the check. The effective mode is what contexts, the D9 buffer, the writer record and the metric carry | PROPOSED (CTO) | RESEARCH 2.3; `src/serve.ts:570-600`; `src/identity/static.ts:112` |
| D-21-05 | **The enforcement check** lives in `src/enforce/` and runs in `startAssembled` before `openJournal`. Checks (fixed IDs): `root`, `ancestor_user`, `owner`, `mode`, `launcher`, `sudo`, `declaration`. Every result is `pass`, `fail`, `declared` or `unreadable`; `declared` and `unreadable` are never shown as `pass`. Injectable seams for unit tests; a real second user in CI. A new public config key `config.enforce` (launcher's fixed argument and environment names, extra paths to own-check, the operator's declaration) and an optional dry-run command `mcpack enforce check` | PROPOSED (CTO); config key and command BOARD (Q1, Q2) | ADR-001 section 4.8; RESEARCH 2.4 |
| D-21-06 | **What a fallback records:** one `error`-level stderr line at start and every hour naming the first failed check; metrics `copy.mode` and `copy.enforcement { requested, reason }`; the existing writer-record `mode` field set to `'watch'`. **No new writer-record field**: the reason stays operational, so no signed format changes | PROPOSED (CTO) | RESEARCH 2.5; `src/journal/format.ts:168` |
| D-21-07 | **Watch mode's pipeline** (RESEARCH 3.2): stages 1 and 2 enforced; stage 4 (`forbiddenFor`) and always-on argument checks enforced (Q4); stages 5 (strict), 6 and 7 evaluated read-only and recorded; stages 8 and 9 not run; every tool dispatched through the unreserved path; the approver listener refuses to start; `declare_intent` approves and records | PROPOSED (CTO); Q4 BOARD | RESEARCH 3.2 |
| D-21-08 | **Watch mode forwards the arguments as sent**, for every tool. Whether it also forwards the caller's `_meta` is Q7. MCPack adds no `_meta` in watch mode | PROPOSED (CTO); `_meta` BOARD (Q7) | RESEARCH 3.3 |
| D-21-09 | **Watch evidence** (Q6 (a)): an `authorized` record with `outcome: 'allow'` and the rule IDs that would have fired plus `watch.would_deny` or `watch.would_hold`; no new field and no new phase. D9's `gap` record keeps its shape. `MCPackMetrics.decisions` gains `wouldDeny` and `wouldHold` | PROPOSED (CTO); BOARD (Q6) | RESEARCH 3.6 |
| D-21-10 | **Quotas in watch mode** (Q5 (a)): not charged, not reserved; cumulative caps aren't evaluated in 2.0; documented | PROPOSED (CTO); BOARD (Q5) | RESEARCH 3.5 |
| D-21-11 | **Scores reach evidence.** A decision's `scores` (capped at 16) are written on the `authorized`, `denied` and `held` records; today none is (RESEARCH 0). The rule engine keeps returning none | PROPOSED (CTO) | `src/pipeline/stages.ts:768`; `src/holds/admit.ts:570` |
| D-21-12 | **`evaluateResponse` contract** (RESEARCH 4.2): `ResponseContext = CallContext & { response: ResultProjection }`; no raw `result`; the output is `{ scores, rulesFired }`, checked as `evaluateCall`'s output without `outcome` and `hold`; core keeps the session and applies `max`; same timer and abort as `runEngine`; the result is never held back; a timeout, throw or malformed output adds `response.unscreened` and the rule `response.timeout` or `response.error`. Where it runs: Q8 | PROPOSED (CTO); timing BOARD (Q8) | RESEARCH 4.2 |
| D-21-13 | **The projection's bounds:** text parts 8 KiB each and 64 KiB in all, binary parts as type, MIME type and size only, `structured` cut at depth 8 and 64 KiB; built only when a hook or a data class needs it | PROPOSED (CTO) | `src/pipeline/reserve.ts:104` |
| D-21-14 | **Session state:** one record per principal in the `StateStore` (`drift` at most 16 names, `reach` at most 64 tools and 32 data classes, `unscreened`, `touchedAt`); written only on change; ends after 24 hours of inactivity, the only way a record shrinks; a run on approval re-evaluates with the current session | PROPOSED (CTO); BOARD (Q9) | RESEARCH 4.3 |
| D-21-15 | **Data-class labels** on tool rules (`dataClasses`, at most 8, `[a-z0-9_.-]`, 64 bytes), sealed in the manifest. A rulebook condition on the session (reach) for the built-in engine: Q9 | PROPOSED (CTO); condition BOARD (Q9) | RESEARCH 4.4 |
| D-21-16 | **Cross-tool rules:** core keeps keyed digests of result leaf values (bounded) and reports matches in `ctx.session.flow`; the adapter is `FlowDetector { name, version, extract(...) }`; the first user is a `flow` rulebook rule on the receiving tool | PROPOSED (CTO); BOARD (Q10) | RESEARCH 5 |
| D-21-17 | **The four invariants** as defined in RESEARCH 6, as seeded property tests (`seeded()` in `src/conformance/seeded.ts`; no new dependency), at least 10,000 cases each in `npm test`, with a negative control per property | PROPOSED (CTO); definitions BOARD (Q11) | RESEARCH 6 |
| D-21-18 | **`argHash`: one form per held call** (option A): the hold's content hash on the run's records too | PROPOSED (CTO); BOARD (Q12) | RESEARCH 7 |
| D-21-19 | **The freeze:** status "Frozen for 2.0.0", no `PROVISIONAL` left in `docs/contracts.md` or `src/contracts.ts` (a test), `contracts: 'adr004-v1'` unchanged, `SUITE_VERSION` 2, "readers ignore an unknown phase" added to section 9.1. The 2.0.0 evidence-vocabulary fixture is written at the release | PROPOSED (CTO); BOARD (Q13) | RESEARCH 8 |
| D-21-20 | **A judged latency run at close**, on the board machine (Node 22.23.3, idle): this phase adds per-call work (session read, scores in records, the response batch). Limits unchanged (D-18-47, D-19-08). If the margin erodes, Phase 22's items 2 and 3 are triggered (Phase 22 list, item 14) | PROPOSED (CTO) | D-20-20 precedent; standing stop list |
| D-21-21 | **Independent reviews** (the board's standing preference): an independent AI review in an isolated clone, then a fresh Claude reviewer, on the contracts draft before sign-off and on the phase before the merge into `main`; at most 3 rounds each | PROPOSED (CTO) | Phases 19 and 20 |
| D-21-22 | **The release switch:** `sameUserCheckReady` becomes `true` in plan 21-15 only, with the board's explicit OK, together with `test/release-guard.test.ts`'s case for the repository and the guard's two texts. Q14 says what evidence the board sees | PROPOSED (CTO); BOARD (Q14) | `20-PHASE-GATE.md` carry 1 |
| D-21-23 | **MRTR and MCP-tasks checks** at Phase 21's start and close (`MCP-TASKS-FOR-HOLDS.md`; carry 8). `@modelcontextprotocol/server` 2.5.0 is the latest on 2026-12-13; no trigger is known to have fired | PROPOSED (CTO) | D-20-22 |

### Claude's Discretion
- File layout within `src/enforce/` and `src/session/`, the exact check and rule-ID names beyond those listed, the property tests' generators, the wording of the docs pages.
- The order of plans touching `src/serve.ts`, fixed in the outline (RESEARCH 11).
</decisions>

<canonical_refs>
## Canonical References
- `.planning/ROADMAP.md` Phase 21; `.planning/REQUIREMENTS.md` REQ-v2-response-hook, REQ-v2-watch-mode, REQ-v2-cross-tool-rules, REQ-v2-invariant-properties, REQ-v2-adr004-freeze, R-34, FU-14, FU-15.
- `../20-adapter-conformance-and-e2e-example/20-PHASE-GATE.md` (Phase 21 carry list, Phase 22 list, board checkpoint 7), `docs/contracts.md` (section 0.4 is the six provisional parts).
- `../16-sdk2-identity-spike/ADR-001-session-identity-and-state.md` (section 4.8, decisions 10 and 11, T-J2, T-J4 to T-J6), ADR-003 (stages), ADR-004 v0 (superseded).
- Code: `src/engine/`, `src/pipeline/stages.ts`, `src/gate.ts`, `src/serve.ts`, `src/evidence/buffer.ts`, `src/identity/config.ts`, `src/journal/dir.ts`, `src/keys/file-provider.ts`, `src/approver/listener.ts`, `examples/e2e/`, `scripts/release-guard.mjs`, `test/release-guard.test.ts`.
</canonical_refs>

<deferred>
## Deferred Ideas
- An asynchronous response hook (a `response` phase), after 2.0, if the freeze text allows unknown phases (Q8, Q13).
- Charging quotas in watch mode after the answer (Q5 (b)); a shadow ledger (Q5 (c)).
- A group-accessible approver socket for another account on the same machine (Q3 (b)); native TLS for the approver listener.
- A typed `wouldBe` field on evidence records (Q6 (b)).
- A reset of a session's drift by an operator (would be a way to lower a score; not planned).
- A hash-method switch in watch mode, `mcpack enforce check --json` as a stable machine interface beyond the first version.
</deferred>

## Board-visible items

Each needs the board's explicit OK; most are signed together with the contracts draft in 21-01.
1. **New public API:** the `config.enforce` key, `mcpack enforce check`, `ResponseContext` and `ResultProjection`, `CallContext.session`, `FlowDetector`, `dataClasses` on tool rules and the rulebook's session and `flow` rules, `mode: 'watch'` (Q1 to Q3, Q8 to Q10).
2. **Behavior changes on unreleased `main`:** every same-user run is watch mode unless the gate runs as another user (Q2); watch mode forwards arguments as sent (Q7); the `run` records' `argHash` (Q12).
3. **Evidence changes:** scores written to records, `toolError`, the `watch.*` marker rules, `response.*` rules (Q6, Q8). No signed-format change is proposed (writer record unchanged).
4. **The check's honesty:** `declared` and `unreadable` results, and what the operator's declaration commits to (Q1).
5. **CI additions:** a job that creates a gate user and runs the example as it (Q2, plan 21-12); possibly on macOS.
6. **The release switch** `sameUserCheckReady` (Q14), at the close.
7. **ADR-004 final for 2.0.0** (Q13), at the close.
8. **The judged latency run** (D-21-20).
9. **Confirm D-21-01:** Phase 21 runs autonomously as Phases 19 and 20 did.

## Questions for the board

Each has options, trade-offs and a recommendation, and can be answered in one line ("Q1 a"). Q1 to Q3 are the separate-user check; Q4 to Q7 watch mode; Q8 to Q11 the hook, state and invariants; Q12 to Q14 the freeze and the release switch. The reasons are in `21-RESEARCH.md`; section numbers are given.

### Q1. What does the separate-OS-user check verify, and what does it only declare? (RESEARCH 2.1 to 2.5)

**Why it matters.** The check decides whether a gate may block anything. It runs on the board's WSL machine, on macOS and on servers. A non-root gate user can't read `sudoers`, and no process can tell which accounts run agents, so part of it can only be the operator's word.

| Option | What it verifies | Consequence |
|---|---|---|
| **(a) The ADR's full list** | not root; no ancestor process (stdio) runs as the gate's user; the journal, locks, key file, approver socket directory, manifest, configuration files and upstream credential files named in `config.enforce` are owned by the gate user with no group or other access; argument and environment names match the launcher's declared set; `sudo` and `doas` files read when readable; a written declaration that no account of an agent can become the gate user, and that approvals come from elsewhere | Matches ADR-001 decision 11 and T-J4 to T-J6; honest about what it can't see: `declared` and `unreadable` are shown as such; the operator must write a declaration |
| (b) (a) without the launcher check | as (a), the launcher left to the docs | Easier to adopt; T-J6 becomes documentation, and a caller could pass arguments or variables to the gate |
| (c) Ownership only | owner and mode of the owned set, root, ancestors | Simple; says nothing about the launcher or `sudo`; weaker than the ADR the board signed |

**Platforms** (in every option): Linux checks the process tree through `/proc`; macOS through `ps`; WSL is Linux, and the docs say a Windows-side process may reach any distro user (not verified, RESEARCH 13), so on WSL enforce needs the agent kept out of that distro. On a laptop where the agent shares the account, the result is watch mode, as ADR-001 says.

**What a fallback records:** a stderr line at start and hourly, `copy.mode` and `copy.enforcement` in `metrics()`, and `mode: 'watch'` in the writer record; no new writer-record field (a signed format).

**Recommendation: (a).** Fail to watch, never to silence.

### Q2. Is there any way to run enforce as the same user? And how does CI prove enforce? (RESEARCH 2.7)

**Why it matters.** After this phase the e2e example, CI and every developer's laptop run in watch mode, because the agent and the gate share a user. The runner's own passwordless `sudo` is FU-15's case.

| Option | What it means | Consequence |
|---|---|---|
| **(a) No override; the operator's declaration in `config.enforce`; CI creates a real second user** | enforce needs a second user, a declaration and the owned files; tests use internal seams; the enforce proof is a CI job running the gate as another user | Keeps the guarantee honest; laptop users rehearse in watch mode, the example's enforce flow needs a second user (the docs give the commands); a CI job needs user creation |
| (b) A public named override (for example `enforce: { unverified: true }`) that enforces as the same user and is marked in the log, metric and writer record | developers get holds and caps on a laptop | Contradicts decision 11: "enforce" would again run where the agent can forge the journal; the marking tells an auditor, it doesn't prevent |
| (c) An environment variable for tests | quick | New env var (board approval needed); the same weakness as (b), and invisible in the config |

**Recommendation: (a).**

### Q3. Which channel serves approvals from another device or account? (FU-14; RESEARCH 2.6)

**Why it matters.** With a separate gate user, the approver socket (inside the journal directory) is reachable only by the gate user, and a group-accessible directory is refused today. A person must approve from somewhere.

| Option | What it means | Consequence |
|---|---|---|
| **(a) Docs only: verified approver tokens over loopback TCP behind a TLS proxy** (works today); the developer approver is a same-user convenience and is flagged | another device: this channel; another account on the same machine: the same channel through loopback | No code; needs an identity provider and a proxy, which a small deployment may not have |
| (b) (a), plus a `socketGroup` option: directory 0750, socket 0660, a named group the approver account belongs to | another account on the same machine through the socket, with the CLI | Small code; the group is the only access control (Node can't check the connecting user); one more security-sensitive surface |
| (c) Native TLS on the approver listener | direct | Out of scope for 2.0 (board: after 2.0) |

**Recommendation: (a).** Revisit (b) with the first deployment that needs it; it is additive.

### Q4. What does watch mode still block? (RESEARCH 3.2)

**Why it matters.** "Blocks nothing on risk; identity and role checks still apply." The edges are stage 4 (a rule keyed to roles), the always-on argument checks, and the transport's raw scan.

| Option | What still blocks | Consequence |
|---|---|---|
| **(a) Identity, role visibility, `forbiddenFor` (a role rule), always-on argument checks and the transport's limits** | everything else becomes `watch.would_deny` or `watch.would_hold` and is forwarded | Matches SC1 ("role-denied calls are still denied"); the always-on checks are about malformed input, not risk |
| (b) Identity and role visibility only | `forbiddenFor` becomes would-deny | Watch shows more of what enforce would do; a role-forbidden tool is then callable, which SC1 says shouldn't be |
| (c) Everything that is not a score | nothing blocks but identity | Not what the requirement says |

**Recommendation: (a).**

### Q5. Does watch mode charge quotas? (RESEARCH 3.5)

**Why it matters.** Without charging, cumulative rules (rolling caps, a plan's call budget, window thresholds) never fire in watch mode, so the trail under-reports them; with it, watch needs its own accounting.

| Option | Consequence |
|---|---|
| **(a) Not charged in 2.0** | Cheap, reuses the unreserved path, a switch to enforce starts clean; single-call rules and plan-required are shown, cumulative caps are not (documented) |
| (b) Charged after the answer, no reservation (2.1) | Cumulative caps shown; new watch-only charge path; enforce starts with real usage |
| (c) Shadow counters in separate keys | Most faithful; most code and a second state to compact |

**Recommendation: (a)**, (b) as a 2.1 item.

### Q6. How does a record say "would have denied"? (RESEARCH 3.6)

| Option | Consequence |
|---|---|
| **(a) Marker rule IDs `watch.would_deny` and `watch.would_hold` in `rulesFired`, the real IDs beside them, `outcome: 'allow'`** | No format change; documented, add-only IDs; a reader greps a rule ID |
| (b) An optional typed field `wouldBe` | Machine-readable, [PUBLIC, STABLE] for good, one more field for every sink |
| (c) A new phase `would_deny` | Clearest in queries; changes the frozen phase list |

**Recommendation: (a).** D9's `gap` record stays as built.

### Q7. What does "byte-identical to a gate-off run" cover? (RESEARCH 3.3)

**Why it matters.** Today the gate forwards canonical arguments and never the caller's `_meta` (RA-11). Watch can forward the arguments as sent. A gate-off client may also send `_meta` (a progress token, for one).

| Option | Consequence |
|---|---|
| **(a) Tool name and arguments as sent; the caller's `_meta` still never forwarded; the test's agent sends none; the docs state the exception** | Keeps RA-11 in both modes; the claim is exact for requests without `_meta` |
| (b) Also forward the caller's `_meta` minus `mcpack/*` in watch mode | Full byte identity; reverses RA-11 for watch and widens what reaches an upstream |

**Recommendation: (a).**

### Q8. When does the response hook run, what is a detector given, and what if it fails? (RESEARCH 4.2)

| Option (timing) | Consequence |
|---|---|
| **(a) Inline, after the tool answers and before the result is returned, same 5 s bound as calls; scores and rule IDs ride the `completed` record** | The next call always sees the score; no new phase; a slow detector slows each call (bounded) |
| (b) Inline, 1 s bound | Bounded cost; a detector needing seconds always times out |
| (c) Off the call path (a `response` phase later) | No added latency; races or waits for the next call; a new phase |

**Also decided with it (recommended):** a detector gets a bounded projection (8 KiB per text part, 64 KiB in all, binary as type and size, structured data cut at depth 8), never the raw result; a timeout, throw or malformed output doesn't block and adds `response.unscreened` to the session; every path that returns a result runs it (direct, run on approval, re-dispatch); a check-back doesn't. **Recommendation: (a)**, with "readers ignore an unknown phase" added to the freeze text (Q13) so (c) can come in 2.x.

### Q9. Session drift, reach and data classes: how far does the built-in rule engine go? (RESEARCH 4.3, 4.4)

**Why it matters.** The session record and data-class labels are core's. Whether the rulebook can *act* on them decides whether a deployment without an outside engine benefits.

| Option | Consequence |
|---|---|
| **(a) Labels on tool rules, a session record per principal (idle for 24 h ends it), and one rulebook condition on reach, usable in `denyIf` and `hold.when`; a run on approval re-evaluates with the current session** | The built-in engine can say "hold if the session has touched `pii`"; a small addition to the sealed rulebook schema; approvals can end if a session turns bad (fail closed) |
| (b) Labels and the session for configured engines only; no rulebook condition | Smaller; a rulebook-only deployment gets no use of the hook |
| (c) (a) with a snapshot of the session taken when the hold was made | Approvals stay valid; an approved action can run in a session that has since gone bad |

**Recommendation: (a).** Also confirm the 24-hour idle end and that there is no operator reset (a reset would lower a score).

### Q10. The cross-tool-rules adapter: name and shape (RESEARCH 5)

| Option | Consequence |
|---|---|
| **(a) Core keeps bounded keyed digests of result values and reports matches in `ctx.session.flow`; the adapter is `FlowDetector { name, version, extract(ctx, signal) }` choosing what to extract; first user: a `flow` rule on the receiving tool** | Small surface; state stays in core so engines and detectors stay deterministic and testable by the suite; exact-match copying only (paraphrase is a detector's job) |
| (b) A full `CrossToolDetector { observe, check }` that keeps its own memory | Most flexible; the detector holds state, which breaks the determinism rule for runs on approval and can't be checked by the suite |
| (c) A rulebook `flow` rule only, no adapter in 2.0 | Smallest; "detectors are adapters" waits for 2.x |

**Recommendation: (a)**, named `FlowDetector`.

### Q11. Are these the four invariants? (RESEARCH 6)

**Why it matters.** "Floors" and "reach" are defined nowhere in the earlier documents.
- **Scores never decrease:** per principal and score name, the stored value never drops until the session ends.
- **Floors hold:** the final outcome is never milder than any component's (deny over hold over allow), in watch too (as the would-be outcome).
- **Hard rules dominate:** `forbiddenFor`, `denyIf`, `critical` hits and D9 win over any engine, score, plan or session state.
- **Reach never shrinks:** tools and data classes touched only grow within a session, across reopen, compaction, key switch and another copy's catch-up.

**Method:** seeded generators already in `src/conformance/seeded.ts` (no `fast-check`, no new dependency), at least 10,000 cases per property in `npm test`, seeds printed on failure, a deliberately broken implementation per property that must fail.

| Option | Consequence |
|---|---|
| **(a) Accept these definitions and the seeded method** | Testable as written; no dependency |
| (b) Change a definition (say which) | Contract text changes before the draft |
| (c) Add `fast-check` | Shrinking; a new dev dependency needs the board's OK |

**Recommendation: (a).**

### Q12. `argHash`: one form per held call, or keep two? (RESEARCH 7; carry 2; section 0.4 item 6)

| Option | Consequence |
|---|---|
| **(A) The hold's content hash on every record of a held call, the run's included** | An auditor ties run to hold by `argHash` and by `holdId`; `statement.contentHash == held.argHash == run.argHash`; the example's auditor gains that check; smallest change |
| (B) The argument hash everywhere, the content hash as a second field | One meaning for `argHash` across the journal; breaks the statement tie; more edits |
| (C) Keep today's two forms as final | No code; auditors link by `holdId` only |

**Recommendation: (A).** Nothing is released, so no stored value is migrated.

### Q13. What does "ADR-004 frozen for 2.0.0" mean, and what version does the suite get? (RESEARCH 8)

| Part | Proposal |
|---|---|
| **Status** | "Frozen for 2.0.0" from the Phase 21 merge: no change to a [PUBLIC, STABLE] item without a recorded board decision; from 2.0.0 the 2.x rule (add optional, never rename or remove) |
| **Provisional marks** | All removed; a test fails if `PROVISIONAL` remains in `docs/contracts.md` or `src/contracts.ts` |
| **Versions** | `contracts: 'adr004-v1'` unchanged; `SUITE_VERSION` 1 to 2 (new checks), typed `number`, so typed callers don't break |
| **Unknown phases** | Add to section 9.1: readers ignore a phase they don't know, so a later phase (Q8 (c)) is a minor addition |
| **Also frozen with it** | `metrics()` (including the new fields), the new CLI command and exit codes, `config.enforce` |
| **Not here** | The 2.0.0 evidence-vocabulary fixture is written at the release (Phase 22) |

Options: **(a) the proposal**; (b) without the unknown-phase rule (a later phase becomes a major change); (c) rename the contract `adr004-v2` (a version name for a freeze, not a change). **Recommendation: (a).**

### Q14. What do you need to see before `sameUserCheckReady` becomes `true`? (RESEARCH 2.7; carry 1)

| Option | Evidence | Consequence |
|---|---|---|
| **(a) CI: the separate-user job green (T-J4 (i) same user gives watch, (ii) gate user gives enforce), T-J5, T-J6, T-J2 in watch mode; plus one run by the board on its WSL machine and one on macOS, following `docs/enforce-mode.md`** | Automated proof and a person following the docs | Publishing stays refused until the board has run it; costs the board an hour |
| (b) CI evidence only | Automated proof | Faster; the docs for WSL and macOS are untested by a person |
| (c) (a) plus a real-client session (Claude Desktop or Claude Code) through a gate user | Closest to use | Another set of setup steps; the client must be able to launch a gate as another user |

**Recommendation: (a).** The switch is flipped in one commit in plan 21-15, with `test/release-guard.test.ts` changed beside it, only on the board's explicit OK.

## Risks
- **Latency on the durable path.** Mitigation: zero cost when a feature is unused, a quick latency cell in plans 21-06 and 21-07, the judged run at close, Phase 22's items 2 and 3 as the fallback.
- **The contracts change once more.** Mitigation: the draft is signed first and independently reviewed; the freeze test.
- **Every same-user run becomes watch.** Mitigation: seams for tests, a real second user in CI, docs that make watch the laptop mode (Q2).
- **A check that claims more than it proves.** Mitigation: `declared` and `unreadable` are never `pass`; the declaration is named in the docs.
- **`src/serve.ts` contention.** Four plans touch it. Mitigation: a fixed merge order (RESEARCH 11).
- **Detector privacy.** Mitigation: the bounded projection, no raw result, docs for adapter authors.

## Board answers (2026-12-13 to 14)

The board answered Q1 to Q14 one at a time, after the CTO reconciled two independent reviews (Gemini and Codex) of the recommendations. Where an answer differs from the recommendation above, the answer here wins; the contracts draft builds from it.

| Q | Board answer |
|---|---|
| 1 | The CTO recommendation (2026-12-13) |
| 2 | The reconciled proposal: no same-user override; operator declarations only for what cannot be checked; CI proves enforce with a separate gate user and an unprivileged agent account; internal test seams; the example says it runs in watch mode. Board noted: admins keep control through admin rights, which the agent must not have (FU-15) (2026-12-13) |
| 3 | The reconciled proposal: approvals over the local approval port with verified approver tokens, a TLS proxy only when reached from another machine; Slack and other tools through a connector bot, ideally beside MCPack so its port stays on 127.0.0.1; the developer approver means watch mode; boot order documented; guide and end-to-end test from a separate account (2026-12-13) |
| 4 | The reconciled proposal: watch still blocks identity, role visibility, forbiddenFor, the always-on argument safety checks and transport limits; risk rules, plans, caps and engine verdicts are recorded as would-deny or would-hold; a strict-parse failure is forwarded as sent, its failed stage recorded, the engine and response hook skipped (2026-12-13) |
| 5 | The reconciled proposal: watch calls do not charge caps in 2.0 (documented); single-call thresholds, including always-hold, still evaluated; skipped cumulative checks marked in the record; behaviour over a journal with enforce usage defined; plan admission limits in watch documented (2026-12-13) |
| 6 | The reconciled proposal (Codex): an optional typed field wouldBe: { outcome: deny or hold, stage } on the allowed record and on plan records; the triggering rule IDs kept; no marker rule IDs; one record per call (2026-12-13) |
| 7 | Final (after both reviewers' adopt-with-changes): progress updates relayed with MCPack's own per-call token, mapped back to the caller, live calls only, rate-limited; traceparent (validated) and tracestate pass by default, baggage dropped; other extension keys dropped in enforce unless allow-listed per tool with a format check; in watch, passed through and the keys enforce would drop are recorded; always stripped: mcpack/ (case, lookalikes, domain form) and MCP-reserved keys; evidence: received key names, dropped count, one keyed hash under facts, nothing under minimal, redacted size-capped values under raw; result _meta passes back minus MCPack keys and host-action keys (www_authenticate); held calls never replay caller _meta; reverses RA-11. Board: test it live with real clients after the phases are finished (2026-12-13) |
| 8 | The reconciled proposal: inline with a 1 s bound; a size-capped projection (about 8 KiB per text part, 64 KiB total, depth and part limits), never the raw result; slow, failed or malformed screening never blocks: session marked unscreened with the reason, late output ignored; negative scores refused; session changes committed durably; each real result screened exactly once on every path, MCPack failures never counted (2026-12-13) |
| 9 | The reconciled proposal: sessions keyed on userKey (the person); data-class labels on tool rules; 24 h idle expiry, no operator reset; reach and unscreened conditions for denyIf and hold rules; approval re-check against the current session version; sessions carried through key switches and compaction; activity persisted; sticky full flags at caps; concurrent session updates merged safely. Plus a swarm guide (per-agent identities for roles, a person resolver grouping agents by job or owner for sessions and caps, never approver tokens for agents). Board requires dedicated cross-agent data-flow tests (agent A reads sensitive data, agent B sends it out: caught when grouped, the gap documented when not), in Phase 21 and again in the live test after the phases (2026-12-13) |
| 10 | The reconciled proposal: core keeps keyed fingerprints of result values per session (person or resolver group); a FlowDetector plug-in decides what a value is, applied symmetrically to results and outgoing arguments; a paged fingerprint ledger within the 16 KiB record limit; unscreened when fingerprints are dropped or extraction fails; detector name and version sealed in the configuration; rules on the receiving tool decide what a match means. Limit documented: copied or embedded data only, not rewritten, summarised, translated or encoded data; the cross-agent tests measure it (2026-12-13) |
| 11 | The reconciled proposal (b): floors are strictest-wins in pipeline order (deny > hold > allow; a critical hit turns allow into deny, an existing hold stands); nothing evicted at the caps (16 scores, 64 tools, 32 classes): a sticky full flag that only tightens; negative scores refused; tests through the real code paths (concurrent copies, expiry, reopen, compaction, key switches) against an independent model; 10,000 seeded cases per guarantee with a failing negative control, seed and steps printed on failure; D9 in watch writes a gap record (2026-12-13) |
| 12 | The reconciled proposal (A): the hold content hash (tool and arguments) as argHash on every record of a held call, the run included, re-dispatch too; across a content-key switch the current key (fittingArgHash), records linked by holdId, cross-key test; the internal argument-only operation hash kept for reconciliation; the example auditor asserts the run argHash equals the held argHash (2026-12-13) |
| 13 | The reconciled proposal (Gemini on unknown phases): ADR-004 frozen for 2.0.0 with nothing provisional left (a test fails on any PROVISIONAL mark); contracts stay adr004-v1; SUITE_VERSION goes to 2; verifyEvidenceChain accepts unknown phases from 2.0.0 and suite 2 checks sinks keep them intact, so 2.x may add a phase; public metrics, config and CLI behaviour pinned; suite 2 run against the packaged exports and an older adapter without the optional hooks (2026-12-13) |
| 14 | The reconciled proposal: the CI separate-user job green (an unprivileged agent account); every ADR-001 startup-check test passing (T-J2, T-J4 (i) to (vii), T-J5, T-J6); one board run on WSL and one on macOS following the new guide; an early check of starting a process as a chosen Linux user from Windows before the guide claims anything for WSL; each run captures requested and effective mode, reason, log line, metric and writer record; the writer record names the reason (board OK given here); the switch and its test flipped in one commit only after explicit board acceptance (2026-12-14) |

**Also decided:**
- **Q7 reverses RA-11** (Phase 18). Both reviewers reviewed the `_meta` design itself; their changes are in the answer.
- **A live test after the phases:** the `_meta` design and the cross-agent data-flow tests are repeated live with real clients and agents once the 2.0 phases are finished, before the release.

**Not covered by the questions** (both reviewers; for the contracts draft and the plans):
1. `mode` in the configuration fingerprint, and whether an enforce copy and a fallen-back watch copy may share one journal.
2. Reserve the `flow` and `session` rule-ID prefixes before the freeze.
3. Write bounded scores into `authorized`, `denied` and `held` records, and merge scores from the rule engine, the risk engine and the response hook.
4. Startup order: trusted paths checked before credentials are opened or the proxy upstream starts; parent directories checked.
5. Watch-mode runtime: which duties run, the hourly fallback line's timer (steady clock, stopped by `destroy()`), the clock alarm in watch.
6. Concurrent session updates merged with compare-and-set (scores by maximum, reach by union).
7. D9 at dispatch, and `toolError: true` records in the analytics view.

## Board decision: the split (2026-12-14)

After three independent review rounds, the combined contracts draft (`21-CONTRACTS-DRAFT.md`, 738343b) still had blockers in both reviews, concentrated in sessions, markers, key rotation, cross-tool fingerprints and multi-step approvals. The board decided:

1. **Phase 21 splits into 21A and 21B.** 21A: the separate-OS-user check, the mode pin and hand-over, watch mode, `_meta` with the progress relay, `argHash`, exact record fitting, the CI and board runs that unlock `sameUserCheckReady`. 21B: the response hook, sessions and pending markers, cross-tool rules, the four guarantees, and the ADR-004 freeze.
2. **Multi-step approvals (A-18) move to 2.1.** In 2.0 a call two engines hold for different approver roles is refused (fail closed); the optional fields can be added in 2.1 without a break.
3. **Each part gets its own contracts draft, review rounds (cap 3) and sign-off.** The combined draft stays as the starting material; its round-3 findings carry into the part they belong to. The board's answers Q1 to Q14 stand.
4. **Fallback for 21B:** if its draft doesn't converge, moving cross-tool fingerprinting to 2.1 is the board's call then.

## Board decision: two simplifications for 21A (2026-12-14)

After the first review round of `21A-CONTRACTS-DRAFT.md` (cd8b3ec), both reviewers rejected the startup and watch sections; most blockers came from the per-copy mode fallback (the mode pin, the hand-over, generation floors, writer allocation) and from unrecorded watch dispatches (gap accounting). The board decided:

1. **The mode is a configuration choice, not a per-copy outcome.** If the configuration declares enforce (`config.enforce`), MCPack enforces, or refuses to start with a fixed text naming the checks that failed; it never falls back. If enforce isn't declared, it runs in watch mode and the log (and the writer record) carries the check's report, so the operator sees why enforce isn't available. No mode pin, no hand-over: every copy reads the same configuration, and a change of mode is an ordinary configuration change under the existing generation rules. This replaces Q1's "a failed check means watch" for a declared-enforce deployment, and makes `config.enforce.require` (A-19) the only behaviour.
2. **D9 refuses in watch mode too.** Evidence before acting holds in both modes: when evidence can't be recorded (buffer limit, low disk, a journal failure), a call that would run gets the generic refusal in watch as in enforce. No unrecorded watch dispatch, no gap accounting. This amends Q4's list of what watch still blocks and Q11's D9 wording.

## Board decision: round-4 close-out (2026-12-15)

After the fourth review round of `21A-CONTRACTS-DRAFT.md` (757571d), the second reviewer still rejected §2 and §9; most findings came from round 3's own additions (provisional holds, the partitioned carried list, the snapshot marker, the 24-hour rate debt). The board decided:

1. **Close by subtraction.** No new record kind, record field, state, key, config option, file, timer or classifier. Allowed: deleting text, refusing at startup with a clear `MCPack: …` message, answering "unavailable, try again", or moving an item to Phase 22 or 2.1 as a documented known limit. The only exceptions are the journal format number (3) and two fingerprint fields (4).
2. **A-30 (provisional holds) is withdrawn.** When a call hold's or plan's write doesn't resolve (a durable timeout, or a journal failure that may have left the batch in the file), the caller gets "unavailable, outcome unknown, try again", not a refusal, and no record is written. If the batch lands later, it is an ordinary pending hold or plan; if it never lands, nothing exists. Known limits: a retry before the landing can make a second hold; a dedupe hit can read a queued hold that never lands (nothing runs); a plan that lands after the answer is orphaned until it expires.
3. **A-31 (partitions) and N22 (rate debt) are withdrawn; A-28 is narrowed.** The single `mcpack/carried` record and today's switch carry rule stay, and Phase 19's Q5 (a) stands. A switch whose carried list doesn't fit one record (about 90 items) is refused at startup with a message naming the count and what to do. Compaction still drops an old-key admission record the carried list doesn't name.
4. **A-26's snapshot marker becomes a journal format number:** every batch 21A writes is format 2, and 21A reads formats 1 and 2 (`BATCH_MAGIC` unchanged). The fingerprint's evidence member gains the checkpoint store's declared status and its `location`. The sudo vectors and H4's bound are corrected.
5. **Deferred, as known limits:** exact answers after a hold or plan write times out go to 2.1; content-key rotation with more carried state than one record holds, and the rate-debt question, go to Phase 22; the file sink's check for a file replaced while held open goes to Phase 22 with the cross-process file-sink lock (until then the docs say not to rotate or replace files in the evidence directory while MCPack runs; 21A's separate-user check denies the agent's user write access to it).
6. **Round 5 is the last outside round:** concise, on the diff only, with both reviewers. Only findings reachable in a real deployment block signing; everything else becomes a known limit. A round-5 blocker in the timeout, carried-state or old-copy areas means cutting that feature from 21A, not patching it.

### Round 5 (2026-12-16)

The fifth and last outside round (`4490c80`, diff only) found no blocker: the first review closed its round-4 findings and signed every section; the second made two majors and six suggested limits. The board approved the fixes (`21A-CONTRACTS-DRAFT.md` §16): the token-taking plan refusal is fenced under one added case in `isFencedBatch` (the only exception to round 4's subtraction rule, replacing the Phase 22 deferral); the "try again" advice is dropped from `UNAVAILABLE`, which changes item 2's wording above (a late hold can be approved and run before a retry, so the text now says the call may still be held and run); `sudo` vector 3 and the `doas` vectors 16 and 29 are corrected; and the carried-list frame counts, the switch refusal's advice and wording, and the newer-format refusal in `journal verify` and `accept-truncation` are stated as the review found them. No sixth round: the draft goes to the board to sign.

## Board decision: 21A contracts signed (2026-12-16)

The board signed `21A-CONTRACTS-DRAFT.md` as written at `18386fa`, with no changes ("signed go"). N11 takes option (a): a deployment without a rulebook or risk engine follows the same rule as every deployment, watch unless it gives `config.enforce`. Every other open item in §8 takes its recommendation, and the changes noted for the board's attention are accepted. Plans 21A-02 onward build from that text.

## Board decision: agent identity review in 21B (2026-12-16)

Anthropic's Workload Authorization Grant (an OAuth grant naming the agent and its organisation, in beta since about 2026-12-08) and self-hosted agent identity tokens give each agent its own verified identity. MCPack keeps verifying callers and issues no identity (D6). The board added three items ("run the spike and add it to 21B+"):

1. **21B:** before ADR-004 is frozen, the contracts draft answers whether `Principal` and the evidence records need an agent field apart from the person (`userKey`) and quota (`quotaKey`) keys. Shape changes land before the freeze; additions can wait for 2.x.
2. **Phase 22:** a docs section on serving such agents with 2.0's configuration (the person claim or a person resolver).
3. **2.1:** budgets at more than one level at once (agent, person, accountable entity), and an example with an external authorization server.

Research: `.planning/AGENT-IDENTITY-SPIKE.md`.

## Board decision: Q1, the refused list's additions (2026-12-16)

21A-13b's board checkpoint fired: the draft's §1.3 names two categories of the native form's refused list ("other JavaScript runtimes", "container runtimes' clients") without any programs, and the build machine had programs that run other code and slip past the named entries. The board adopted the proposed additions in full ("ok lets do the list as described"). The list only grows; each addition refuses, none loosens:
- **Interpreters:** `perl*`, `ruby*`, `php*`, `lua*`, `tclsh*` (in place of the exact `perl`, `ruby`, `php`, `lua`, `tclsh`: supersets), `pypy*`, `mawk`, `nawk`; shells `ash`, `mksh`, `csh`, `tcsh`, `rbash`, `pwsh`.
- **JavaScript runtimes:** `nodejs`, every name that starts with `node` and isn't exactly `node` (a renamed Node would skip the Node form's option allow-list; `node` itself is the Node form), `deno`, `bun`, `qjs`.
- **Container runtimes' clients:** `docker`, `podman`, `nerdctl`, `ctr`, `crictl`, `runc`, `crun`, `kubectl`.
- **Process wrappers:** `setarch`, `i386`, `x86_64`, `linux32`, `linux64`, `prlimit`, `script`, `watch`, `sg`, `newgrp`, `dbus-run-session`, `ip`, `find`, `capsh`, `pkexec`; on macOS `arch`, `sandbox-exec`, `caffeinate`, `osascript`.

Q2 (the native form's header test) and Q3 (the reference layout's `HOME`) were open when this was recorded.

## Board decision: Q2, the native form's header test is strict (2026-12-16)

The board chose the strict native test ("strict native"): a native upstream program must be this machine's own executable format and processor with a well-formed header, not merely start with an ELF or Mach-O header. On Linux: an ELF file whose class, byte order and machine match the running process and whose type is an executable or a shared object; on macOS: a 64-bit Mach-O executable for this processor, or a universal binary with a slice for it. Anything else fails `upstream` (it would otherwise run through `/bin/sh` or an emulator). `binfmt_misc` isn't read (documented; a 2.1 item). Consequence to document: an x86_64-only program on an Apple Silicon Mac (run through Rosetta) is refused. The board asked whether Q1 and Q2 could be overridden per deployment ("allow this perl process on this mcpack server"); that question was open when this was recorded.

## Board decision: declared programs, a per-upstream override of `upstream`'s program rules (2026-12-16)

The board asked for "a config that allows the dev to allow a specific process or runtime to be named" ("ok add the override"), after Q1 and Q2 made the `upstream` check refuse interpreters, runtimes, container clients and wrappers, and any program that isn't this machine's own native executable. Removing names from the refused list was considered and rejected: the list is MCPack's, the same for every deployment; it would make an interpreter pass as a "native" program and report `pass` while checking neither the script it runs nor the folders it loads code from. The override is scoped, checked where it can be, and reported as the operator's word, not MCPack's.

The design (CTO, from the board's direction):
- **`config.enforce.declaredPrograms`:** an array of at most 16 entries `{ upstream, program, code }`, read into the frozen snapshot with `config.enforce`'s other keys, with the same bounds style (§1.2; unknown keys refused).
  - `upstream`: the `id` of a `config.upstreams` entry; each upstream at most once. An `id` that isn't an upstream is a startup configuration error (`MCPack: …`), and so is `declaredPrograms` without `config.upstreams`.
  - `program`: an absolute path, which must lead (through its links) to the same file as that upstream's `command`. Otherwise `upstream` fails.
  - `code`: 1 to 16 absolute paths, the files and directories the program loads code from that the operator vouches for: the script and its module folders, for example `/opt/billing/server.pl`, `/opt/billing/lib` and the runtime's own library folders. Each is judged like an `upstreamCode` entry: it joins the trusted set, so `owner` and `mode` require it, and every directory above it, to be root's and not writable by group or others. A missing one fails `owner`.
- **For a declared upstream, the check skips only:** the refused list (both name checks), the program-form identification (Node form, native header test, "`upstreamCode` names itself") and the Node option allow-list. **Still applied:**
  - an absolute `command` that is a regular file; the program joins the trusted set as a leaf, so `owner` and `mode` judge it and its directories;
  - the `env` rule (no launch-sensitive name but `HOME`);
  - the working-directory rule;
  - every argument that resolves to an existing path must be root's or the gate user's, as for the native form;
  - `upstreamCode` must still be given (a proxy deployment needs it in enforce mode).
- **Report:**
  - When at least one upstream is judged under a declaration and none fails, `upstream`'s status is `declared`, as `wsl` reports `windowsSideTrusted`. Its detail names each declared upstream and its program, display-escaped and bounded, with a fixed phrase saying the operator vouches for it (`config.enforce.declaredPrograms`).
  - `declared` lets enforce mode start, and appears in the startup report, `metrics().copy.enforcement`, the writer record's `enforcement` and `journal verify`'s writer lines, exactly as `wsl`'s does.
  - A failure in any upstream is still the check's `fail`.
- **Not done:** MCPack doesn't learn a runtime's search path or its loader variables (`PERL5LIB`, `PYTHONPATH`, `RUBYLIB` and the like). The operator lists the folders, and the docs say how to find them (`perl -V`, `python3 -c 'import sys; print(sys.path)'`) and that the protection is only as good as that list. A runtime-aware Python form stays a 2.1 candidate.
- **The draft:** an appended amendment records this. §1.3 and §1.4's signed text stays as it was.

## Board decision: Q3, the reference layout's home is root's (2026-12-16)

The draft's reference layout set `HOME=/srv/mcpack-gate` and made that directory the gate user's, but `$HOME/.node_modules` and `$HOME/.node_libraries` are code folders whose every path component must be root's (`owner`), present or not, so the layout failed its own check. The board chose (a) ("ok go with a for q3"): `/srv/mcpack-gate` is root's, mode 0755, and the gate's private files (the journal directory, the key file, the approver socket's directory, the developer approver's token file and anything else the layout puts there) move to `/srv/mcpack-gate/private/`, the gate user's, mode 0700. The check is unchanged; option (b), letting an absent code folder pass when the gate user could create it, was rejected (a tool running as the gate user could plant code that the next start loads). Built in 21A-24b (the example and the `separate-user` CI job's layout) and 21A-27c (`docs/enforce-mode.md`, the reference layout and its commands); the draft's layout text gets a one-line amendment note in 27c.

## Board decision: the Python form is a 2.1 candidate, to be evaluated (2026-12-16)

A runtime-aware Python form for the `upstream` check (Python started isolated, `-I`; MCPack finding and judging the interpreter, the virtual environment and its packages itself, reporting `pass`) goes to 2.1, and the board will first evaluate whether it's needed ("python 2.1 (and we have to evaluate if we need it)"): in 2.0, `config.enforce.declaredPrograms` already lets a Python upstream run in enforce mode as `declared`. The board also called HTTP upstreams (proxy mode connecting to a remote MCP server's URL) critical for 2.0; deferred to 2.1 in Phase 18 (18-18, `STATE.md`); where it goes in 2.0 was open when this was recorded.

## Board decision: HTTP upstreams in 21B (2026-12-16)

The board moved HTTP upstreams (proxy mode connecting to a remote MCP server's URL) from 2.1 into 2.0, as the lead item of 21B's contracts draft ("yes add http upstreams to 21b"). 1.0's Stripe harness never did this: it started `npx @stripe/mcp` locally over stdio, and that process called Stripe's API; hosted MCP servers can't be fronted at all in 2.0 as built. The scope the draft settles, and success criterion 4, are in `ROADMAP.md` under Phase 21B. 21A's signed contracts are unchanged.

## Board decision: the README roadmap keeps cluster mode (2026-12-16)

21A-27c's board checkpoint forbids the operator docs to promise a cluster mode; the README's Roadmap line "**After 2.0:** copies of one deployment on several machines (a cluster mode)" predates it. The board chose to keep it as written ("a keep"): a roadmap direction, not a promise in the operator docs. The other README lines 27c rewrote don't promise it.

## Board decisions at close-out: the gate file's ten questions (2026-12-19)

The board answered `21A-PHASE-GATE.md` §9 in the terminal on 2026-12-19, each with the CTO's recommendation:
1. **Stricter than the signed draft:** all 21 standing items accepted (§8, items 21 and 22 included: the host-action name on its last non-empty segment, and paths inside a declared upstream's options with their fail-closed false positives such as `--log-dir=/tmp`).
2. **The `npm_` prefix:** matched in any letter case (the launch-sensitive list grows; [DOCUMENTED; the list only grows]).
3. **`CallContext.remaining`:** dropped from watch too (subtraction): neither mode sets it in 2.0, and `docs/contracts.md` says so.
4. **The developer approver:** kept and documented as inert in 2.0 (enforce refuses it at startup; watch makes no holds). Removing it would change the 11-check startup line and the manifest fingerprint at close-out; revisit with 2.1's same-user work.
5. **Watch records' plan:** a watch copy's `authorized` and `completed` records name the plan the call presented and would have used, not `null`; enforce records unchanged.
6. **`sameUserCheckReady`:** flipped in its own commit after the board's WSL and macOS runs pass, before the merge into `main`.
7. **(Folded into 1.)**
8. **The declared program's detail:** deferred to 2.1 (every place to show it is a signed format).
9. **The SDK issues:** file the unsafe-integer `progressToken` issue only (the dropped progress report is fixed in SDK 2.6.0); the board sees the text before it's posted.
10. **Allowlist entries with capital letters:** refused at startup (`MCPack: …`, host names in lower case), the same on every SDK.

**Reviews (D-21-21):** a Gemini review of the whole diff against `main` in an isolated clone, then a fresh-context Claude pass on the separate-user check and the `_meta` rules; at most 3 rounds; only real-deployment findings block; close by subtraction.

## Board decisions before the final 21A code (2026-12-21 to 22)

Six decisions, given in the terminal. Where one differs from an earlier decision, this one applies.

1. **WSL's live run is no longer required** for `sameUserCheckReady` or for a release (changes decision 6 of 2026-12-19, and Q14's "one run on WSL"). Enforce mode on WSL is labelled **"experimental, not verified on a real machine"**. The `wsl` check and `windowsSideTrusted` stay as they are. The macOS run is still required (decision 6 below).
2. **Gate file section 8, items 23 and 24:** accepted.
3. **Item 25 (an argument path that doesn't exist yet):** the rule is accepted as built, with no exceptions in 2.0. Its error must be clearer: name the argument and the fix (a folder owned by the gate's user). Texts only; no verdict changes. A per-argument override (`declaredArguments`) was considered and withdrawn: the upstream is spawned as the gate's own OS user (`src/transport/upstream-stdio.ts`), so a link an agent makes in an exempted path could expose the key file or overwrite the journal even if no code runs.
4. **Phase 21B gains a requirement:** the tool server can run as its own OS user, without access to the gate's keys or journal. It goes with HTTP upstreams, first in 21B (`ROADMAP.md`, Phase 21B).
5. **SDK minimum:** the `@modelcontextprotocol/server` and `@modelcontextprotocol/client` peers go from `^2.4.0` to `^2.6.0`. **Reversed by the board on 2026-12-22: both stay `^2.4.0` for 2.0** (2.0 uses nothing that needs 2.6, and about 80% of the SDK server's downloads that week were older versions). MCP tasks come in 2.1 as an optional feature that needs SDK 2.6 or later; with it on and an older SDK installed, startup is refused with a clear message.
6. **The macOS live run** is done in a temporary macOS virtual machine on the board's Mac, and the gate record says it was a VM. **Changed by the board on 2026-12-22, twice:** first, it runs on a GitHub-hosted Mac instead; then, after that run failed at the gate's start (`launcher` refuses `__CF_USER_TEXT_ENCODING`, which macOS adds), **enforce mode on macOS is skipped for now and tracked in issue #13**, because MCPack's enforce mode is for servers. So no macOS run is required for 2.0, the `launcher` check doesn't change, and the docs say enforce mode doesn't start on macOS. `sameUserCheckReady` still needs the board's explicit OK.

### Acceptance criteria

**Decision 1 (WSL label; docs only):**
- [x] `docs/enforce-mode.md` (the platforms section, the `windowsSideTrusted` and `wsl` rows' section, and the results table's WSL row) says enforce mode on WSL is "experimental, not verified on a real machine"; the WSL row says the run isn't required for 2.0, never that it passed.
- [x] `docs/enforce-live-run.md` marks the WSL leg optional and keeps its steps. README (with its copy `docs/docs.md`, `cmp` clean) and `docs/journal.md` carry the label wherever they send Windows users to WSL for enforce mode; the CHANGELOG lists the limit.
- [x] No change under `src/enforce/`: the `wsl` check, its statuses and `windowsSideTrusted` are untouched, and their tests pass unedited.

**Decision 3 (item 25's error text; security code):**
- [x] The exact texts are appended to `21A-CONTRACTS-DRAFT.md` as an amendment (board, 2026-12-22), confirmed by the board that day; §1.6's signed text isn't edited. The amendment lists the rare cases that keep the signed text alone; where it and the criteria below differ, the amendment applies.
- [x] When a missing argument path causes the failure, the detail names the upstream's ID, the argument (its place in `args` and the path judged), the directory that fails and why, and the fix. This holds for all three checks that can report it: `upstream` (the directory is another user's), `mode` (`/tmp/out.json`: today the text names only `/tmp`, not the argument) and `owner`.
- [x] A failure with any other cause keeps its signed text byte for byte, one about the same directory reached another way included.
- [x] No verdict changes: the existing cases in `test/enforce-upstream.test.ts` and `test/enforce-paths.test.ts` keep their status and check ID; only the detail text of missing-argument cases moves.
- [x] Paths are display-escaped and cut as today. The text shows the path judged, never the rest of the argument or another argument (an argument can hold a credential).
- [x] Added 2026-12-22 (the draft's Amendment 2): argument text that might hold a password isn't shown. Only a plain absolute path (no `:`, no `=`) is; otherwise the text says `args[<n>]`. It also covers a missing argument's `belongs to user` text, `can't be examined`, and a refused Node option's value. Tests put a marker secret in each shape and require that no detail contains it.
- [x] New tests, each failing on the old text: `/tmp/out.json`; a path under another user's directory; a path under the gate user's directory that others can write; one part of a `:` list; a path inside a declared program's option.
- [x] `docs/enforce-mode.md`'s detail table and `docs/contracts.md` match the code.

**Decision 5 (SDK minimum, as reversed on 2026-12-22):**
- [x] The peer ranges of `server` and `client` are `^2.4.0` in `package.json`, and that of `server` in `packages/mcpack-oidc/package.json`. Development stays on 2.6.0 (dev ranges `^2.6.0`, the lockfile unchanged but for the peer ranges); still no runtime dependencies. `@modelcontextprotocol/node` stays `^2.1.2`.
- [x] CI's SDK floor cell runs server 2.4.0, client 2.4.0 and node 2.1.2; the "latest 2.x" cell stays; SDK 1.x client jobs are untouched.
- [x] `test/progress-burst.test.ts` requires 4 of 4 same-read progress reports on SDK client 2.6 or later, and below that exactly what the SDK client delivers. The known limit is back in `docs/watch-mode.md` and the CHANGELOG, and recommends 2.6.0 or later.
- [x] The startup refusal of capital letters in `allowedHosts` and `allowedOrigins` stays (decision 10 of 2026-12-19).
- [x] README, `docs/docs.md`, `docs/enforce-mode.md`, `docs/enforce-live-run.md` (its pinned install), `packages/mcpack-oidc/README.md`, CLAUDE.md and the CHANGELOG's upgrade notes name `^2.4.0` as the requirement; install commands may recommend 2.6.0. Historical records under `.planning/` keep the version they were run on.
- [x] The full suite, the rc18, rc19 and rc21a self-checks and `npm run example:e2e` pass on 2.6.0, and the suite on the 2.4.0 floor in CI. This lands before the macOS live run and the judged latency runs, so both measure what ships; the `a58cc87` comparison runs on its own lockfile (SDK 2.4.0), and the gate record says so.

## Board decision: 21B is split into 21B and 21C (2026-12-26)

"yes split it and start the remote tool server design". **21B** is remote tool servers: HTTP upstreams, and a tool server that runs as its own OS user. **21C** is everything else that was in 21B: the response hook, sessions, cross-tool rules, the four guarantees, the agent-identity review and the ADR-004 freeze (answers Q8 to Q11, Q13 and Q15 apply to 21C). Each part has its own contracts draft, which the board signs before any code. Both ship in 2.0.0. Why: the parts don't depend on each other; 21C has answers and an old draft while remote tool servers had no design; and a delay in cross-tool rules can't hold up remote tool servers. Records written before this date say "21B" for both.

## Board decision: a changed server or credential cancels waiting approvals (2026-12-26)

"cancel them". When the operator changes an upstream's URL or credential, holds that are waiting, or approved and not yet run, are ended and the agent must ask again. The cost, accepted: replacing a key for the same account means approving again. Details, and what the 21B draft still has to settle, are in `21B-REVIEW-RULINGS.md`.

## Board decision: the 21B contracts are signed (2026-12-26)

"sign, start". The board signed `21B-CONTRACTS-DRAFT.md` with the recommendation, option (a), in all seven decisions; its §13 lists what the signature covers. The board was told that some cancelled items get no evidence record of their own if MCPack's own keys changed too, that the last corrections had no second review, and the rough build cost ($210 to $440 across 14 PRs).

1. A tool server on the same machine uses HTTPS too.
2. Servers MCPack starts itself stay as they are in 2.0, and the docs say plainly that they can read MCPack's keys.
3. A call that was certainly never sent is recorded as such and its usage given back; a used approval must be asked for again.
4. A new connection for every call.
5. A server on the same machine that accepts calls without the right login refuses startup; elsewhere it prints a warning.
6. When the remote server ends the session, MCPack opens a new one if the tools are unchanged.
7. "Cancel them" also covers agents' plans and servers MCPack starts itself.

## Board decision: the 21C contracts are signed (2026-12-28)

"sign 21C". The board signed `21C-CONTRACTS-DRAFT.md` with the recommendation, option (a), in all three decisions, after a summary of what 21C does, the three questions with what each answer gives up, that agents set up as different people aren't connected, and the rough build cost ($84 to $225, 7 to 25 running hours). The draft's §14 lists what the signature covers, its twenty changes to signed text (§0.2) included.

1. Recognising copied data waits for 2.1 (this replaces the answer to Q10). In 2.0 a rule can act on what a person's agents have read, so harmless calls after it are held too.
2. No field for an agent's own identity now; what `userKey` and `quotaKey` mean is fixed (§7.4). From the records alone, an auditor can't connect the agents of one person or team.
3. With a detector on, an answer waits up to 10 seconds for the disk and is then withheld, a payment's confirmation included.

## The user's decisions of 2026-12-28 and 29, after the signature

- **21B, "approve the changes" (2026-12-28):** the additions that QA of 21B's PRs 7 and 8 led to are part of the signed text: §1.2 and §1.3, §1.4, §2.6, §3.6, §4.3 and §5.3 of `21B-CONTRACTS-DRAFT.md`, each dated there.
- **21C, corrections:** §1.2 and §7.2 (2026-12-28), §2.2, §2.3 and §2.4 (2026-12-29). The text said more than is true, or contradicted itself; no behaviour changed.
- **21C, two new rules (2026-12-29):** a later `clock-reset` with an earlier time lowers stamped answers and sessions again (§6.4); a session record nobody can read is deleted after 24 hours and a minute without a change (§6.3).
- **`docs/contracts.md` §15.1 (2026-12-29):** step 9, a copy that stops gives its callers up to 5 s to read their answers (22-23).
