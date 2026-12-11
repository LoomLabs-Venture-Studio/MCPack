---
phase: 19-sealed-policy-shared-journal-evidence
plan: FIX-noplan-latency
kind: fix (not a numbered plan)
status: complete (awaiting CTO review)
---

# 19-FIX-noplan-latency Summary: role-only deployments run without evidence (D-19-04)

The phase head broke the board's ungated limits: G0′ − B1′ was 1.06 ms at N=1 (limit 1 ms) and 1.688 ms at N=32, with CI upper bound 2.135 ms (limit 2 ms). The CTO's diagnosis holds. G0′ is a role-only deployment, and board decision Q1 (b) (D-19-04) says such deployments "run as v1.1 did", without evidence. Yet since 19-05 every call built an `authorized` and a `completed` record and committed both into the in-memory store, and since 19-11 analytics read them back. This fix builds and writes no evidence record in a deployment with no journal, no rulebook and no risk engine. Analytics there get each call and denial at the same decision points, with 19-11's meaning. Every other deployment is unchanged. G0′ is back near `main` (0.815 and 0.831 ms at N=1; N=32 PASS) and Gp′ still passes.

Commits on `fix/19-noplan-latency` (from `feat/19-sealed-journal` at 66be4db), not pushed:
- `9ab332c` perf(19): role-only deployments build and write no evidence (D-19-04)
- `a073f76` test(19): no evidence for role-only deployments, analytics unchanged (ND-1 to ND-7)
- this summary

## 1. The profile

**Method.** I built `main` (9b4a8af) in a separate worktree, removed afterwards with plain `git worktree remove`. A scratch script outside the repo (not committed) built one G0′ in process with the harness's own `makeMCPack('L1', …, 'direct')` and the identity kit. It ran 2,000 warm-up and 20,000 or 40,000 measured calls, closed loop, one fresh process per run, alternating trees, on Node 22.23.3 with the machine idle. It reported latency, retained heap after a forced GC, and GC pauses, and with `--cpu-prof` (50 µs sampling) a CPU profile, summed per call by category.

**Whole calls, in process** (absolute latency, not the harness's paired difference; two runs each):

| | `main` | phase head (66be4db) |
|---|---|---|
| N=1 mean / p50 per call | 0.213–0.217 / 0.177–0.179 ms | 0.286–0.298 / 0.243–0.256 ms |
| N=32 wall time per call (CPU bound) | 104.4–107.5 µs | 129.8–130.9 µs |
| heap retained after 22,000 calls (forced GC) | 5–46 MB | 90 MB |

**Where it goes** (CPU per call from the profiles, branch minus `main`; the profiler adds its own overhead):

| Category | N=1 | N=32 |
|---|---|---|
| record building (`records.ts`, facts, the profile) | +11.8 µs | +5.9 µs |
| keyed digests (argument hash, principal pseudonym; HMAC-SHA384) | +8.4 | +3.5 |
| the store commit (memory store: `JSON.stringify`, size check, `Map` insert) | +7.6 | +4.3 |
| stage 9's hook (`authorizeUnreserved`, `commitInTwo`, the settle) | +5.1 | +1.8 |
| GC | +4.3 | +5.4 |
| microtasks (the extra awaits) | +3.8 | +1.2 |
| `dispatchReserved` and its AbortController | +3.0 | +1.4 |
| the analytics view (`observe`, events on commit) | +2.5 | +0.9 |
| canonicalisation | +1.0 | +0.2 |
| metrics, the drain, the checkpointer | 0 | 0 |
| unchanged code running slower (SDK, HTTP, zod, identity) | +38.8 | +5.7 |
| **total** | **+84.7 µs** | **+30.3 µs** |

- **N=1 is all CPU.** Idle time is about 0 in both trees: nothing waits on I/O or a timer. The added work sits on the critical path.
- **The drain, the checkpointer and metrics cost nothing per call** in a role-only deployment. Without a journal there is no drain, no checkpointer, no D9 buffer and no fsync. Their modules show only load-time samples (`evidence/checkpoint.ts`: about 0.01 µs per call over the run). Metrics are integer counters plus a registry that is read only when `handle.metrics()` is called.
- **The memory store keeps every record forever.** Each call left two records' JSON in its `Map`: about 4 KB a call, never freed. That cost appears as the GC line and as the slowdown of unchanged code (more promotion, colder caches). It is also a production defect: a role-only deployment's heap grew without bound (about 4 GB per million calls). The fix removes it (ND-7).
- **Per-call evidence work is about 40 µs at N=1 and 25 µs at N=32**, plus the heap effect. At N=32 the per-call CPU multiplies by the queue: 32 × about 25 µs is roughly the 0.75 ms the p50 moved, which is the N=32 regression.

## 2. The fix

| File | Change |
|---|---|
| `src/serve.ts` | `Assembled.recordsEvidence`: true with a journal (or, in tests, an injected store in its place), a rulebook or a risk engine. Passed to the gate. `withUpstreamEvidence` is skipped without evidence. The startup notice ("no journal configured: decisions are not recorded") now uses the same field, so the notice and the behaviour cannot drift apart. |
| `src/state/records.ts` | `withoutEvidence(store)`: every `evidence/…` key a batch writes is left out, with its `expect: 0`. Operation, plan and admission records and outbox entries commit as they were; `notAfter` and the gate clock are kept. `takesEvidence(store)`: false only for such a store. |
| `src/gate.ts` | `GateOptions.recordsEvidence` (internal, default true; refused with a rulebook or a risk engine). Without evidence, the store is `withoutEvidence(store)` with no `mapEvidence`, profile or view wrapper, and nothing is built. Refusals go to `analyticsView.note()` with the fields their `denied` record would have had (the tool as `toolRefOf` names it, hashed when unknown). A call is noted once the tool has answered, as its `completed` record would have been, at the gate time it settled. A clock alarm warns and writes no record. |
| `src/pipeline/stages.ts` | `PipelineConfig.recordsEvidence`: without evidence, the P1-5 fast path skips stage 9's hook and dispatches at once, exactly as Phase 18 did (`main`'s fast path). |
| `src/pipeline/reserve.ts` | Over a store that takes no evidence: a no-rule call without an operation ID returns `true` (a backstop; the pipeline already skips the hook). An operation MCPack names keeps its operation record for reconcile but builds no `authorized` record. Settlements build none (the one `update()` helper). |
| `src/plans/plan-store.ts` | `declare_intent` builds no `plan` record (approved, refused, clock refusal, unused burst) and no argument hash, which only records and held plans use. The unused-burst state logic now reads an explicit flag instead of `extra.length > 0`, which is identical when recording. |
| `src/approvals/queue.ts`, `src/approvals/dead-letter.ts` | A refused decision or action builds no record. Holds need a rulebook or a risk engine, so a role-only deployment only ever refuses here. |
| `src/evidence/analytics-view.ts` | `usageEventOfFields()`: 19-11's mapping, now the one function both paths use (`usageEventOf(record)` delegates to it). `AnalyticsView.note(fields)`. |

**Write none and build none are layered.** The store wrapper guarantees no evidence record is written by any module, including future ones. The `takesEvidence` checks are the cost: with a store that takes evidence, every changed expression produces the same batches as before. Nothing in `src/index.ts` or `src/types.ts` changed. `StateStore`, `AnalyticsView` and `Assembled` are internal.

**Evidence of every other deployment is unchanged.** The only new branch on their path is `records ? … : …` on the same builders, and every EVD, AN, rc18 and journal test passes with unchanged expectations (the one exception, EVD-8, is listed below and asserts the same records).

## 3. Latency, before and after

**Before** (the CTO's full-method measurements, board method `latency-v2.ts --gated --reps 15`, Node 22.23.3):

| Variant | `main` (9b4a8af) | phase head 6a2d966 | Board limit |
|---|---|---|---|
| G0′ − B1′ (ungated) N=1 | 0.799 ms | **1.06 ms (FAIL)** | 1 ms |
| G0′ − B1′ (ungated) N=32 | 0.783 ms | **1.688 ms, CI upper 2.135 (FAIL)** | 2 ms |
| Gp′ − B1′ (plan-gated) N=1 / N=32 | 1.292 / 15.5 ms | 1.326 / 16.0 ms | 1.5 / 20 ms |

**After** (my runs, judged-style: the marker `~/wt/.mcpack-judged-run` created, then a wait until no other vitest/tsx process ran and load was under 1.5, then the run, then the marker removed by `trap`; Node 22.23.3; branch and `main` alternating; every run exit 0). HL estimate, 95% CI in brackets:

| Run | G0′ − B1′ N=1 | G0′ − B1′ N=32 | Gp′ − B1′ N=1 | Gp′ − B1′ N=32 |
|---|---|---|---|---|
| 1. branch (a073f76) | **0.831** [0.771–0.891] PASS | **0.804** [0.325–1.485] PASS | 1.353 [1.319–1.386] PASS | 16.557 [16.206–16.926] PASS |
| 2. `main` (9b4a8af) | 0.773 [0.731–0.816] PASS | 0.277 [0.044–0.709] PASS | 1.264 [1.223–1.304] PASS | 15.336 [14.917–15.859] PASS |
| 3. branch (a073f76) | **0.815** [0.759–0.864] PASS | **0.811** [0.272–1.236] PASS | 1.341 [1.304–1.373] PASS | 16.459 [16.149–16.844] PASS |
| 4. `main` (9b4a8af) | 0.782 [0.750–0.815] PASS | 0.461 [0.049–0.792] PASS | 1.281 [1.244–1.318] PASS | 15.431 [14.988–15.847] PASS |

The targets are met:
- G0′ N=1 is 0.815 and 0.831 ms: at most 0.85 ms, and the CI upper bound (0.864 and 0.891) is under 1 ms;
- N=32 passes, with CI upper 1.236 and 1.485 against 2 ms;
- Gp′ passes at both N, unchanged by this fix (its evidence is kept; the difference from `main` is Phase 19's durable evidence, as in the CTO's head measurement).

**The residual over `main`.** It is about +0.04 ms at N=1. At N=32 the branch measured 0.80 to 0.81 ms; `main` measured 0.28 and 0.46 ms in my runs and 0.783 ms in the CTO's, so the branch sits inside `main`'s own run-to-run range there. In process after the fix:

| | `main` | fix |
|---|---|---|
| N=1 mean per call (three alternating pairs) | 212 / 213 / 221 µs | 219 / 225 / 217 µs |
| N=32 wall time per call (three alternating pairs) | 105.1 / 106.9 / 106.2 µs | 107.9 / 109.1 / 106.5 µs |
| heap retained after 22,000 calls | 46 MB | 46 MB |

That is about 2 µs of CPU per call. The profile puts it in:
- Phase 19's lone-surrogate checks (`canonicalString`, `hasLoneSurrogate`, `carriesLoneSurrogate`, `mapVerifiedToken`; about 2.5 µs at N=1, profiled), which every configuration needs;
- the analytics note and its promise (about 0.2 µs);
- noise spread over unchanged code.

Nothing else in Phase 19 runs per call on this path for a feature the role-only configuration lacks. As instructed, I stopped there rather than try further changes.

## 4. Tests and gates (Node 22.23.3)

**Changed expectation, one test group, as the brief foresaw.** EVD-8 (wrap) and EVD-8 (build) in `test/evidence-records.test.ts` read evidence from role-only deployments built by `mcpack()` and `createMCPackServer()`, which under D-19-04 keep none. They now assemble the same deployments the way those entry points do (`createWrapBackend` with `WRAP_CONFIG_KEYS` and `toolUpstream: 'wrap'`, or `createBuildBackend`), with an injected test store in the journal's place, as EVD-8 (proxy) already did. Their assertions are unchanged; the `createMemoryStateStore` mock that only they used is gone. No other existing test changed.

**New: `test/no-evidence.test.ts`** (13 tests):
- **ND-1.** A role-only deployment builds no record (the three builders are counted with a module mock) and writes none.
  - This holds at every decision it can reach: calls direct and through `call_tool`, a tool error, a handler that throws, a role denial, unknown and reserved names, no role, a stage-5 argument refusal, no principal, a check-back, a malformed `call_tool`, a scan refusal, `declare_intent` approved and refused, a named operation and its replay, and an approval and a dead-letter action on an unknown hold.
  - It holds through the gate, `createMCPackServer` and `mcpack()`. Operation and plan state is kept.
  - A `declare_intent` flood past the default admission burst gives the same answers and plan metrics as with evidence.
- **ND-2.** The same scripted run with and without evidence (one content key) gives the same answers and the same `getAnalytics()` calls, denials, searches, misses and summaries, unscoped and for every role, apart from times. With evidence, records of six phases; without, none.
- **ND-3.** `recordsEvidence` is false only with none of a journal (or injected store), a rulebook or a risk engine. An injected store's records are as before. The startup notice is printed for a role-only deployment and not for an injected-store one.
- **ND-4.** `withoutEvidence` and `takesEvidence`: what is dropped and kept, the same batch object when there is nothing to drop, and reads, the clock and close forwarded.
- **ND-5.** The fast path skips stage 9's hook without evidence, while an operation ID still reaches it. The quotas over such a store build nothing. The gate refuses `recordsEvidence: false` with a rulebook or a risk engine.
- **ND-6.** `handle.metrics()` of a role-only deployment (§8): `journal` and `evidence` are null; `decisions` are counted; `records` are all zero.
- **ND-7.** 300 calls leave the role-only store empty, where the evidence-keeping twin holds 600 records. The clock alarm warns, is counted and writes nothing.

**Gates**, chained with `&&`, all passed (exit 0):
- `npm run typecheck`, `npm run typecheck:test`, `npm run build`, `cmp README.md docs/docs.md`;
- `npm run check:invisible`: 503 files clean;
- `npm run test:coverage`: 87 files, **3,848 tests**, statements **99.86%** (12,151 / 12,167). The base 66be4db had 86 files, 3,835 tests, 99.86% (12,097 / 12,113). No uncovered statement is new: the two uncovered statements on changed lines in `plan-store.ts` (813, 882) are base 805 and 872, where only the condition was renamed;
- `npm run test:multi`: 2 files, 6 passed, 1 skipped (T-D1 full volume, which needs the CI job's mounted volume);
- `npm --prefix packages/mcpack-oidc run test:coverage`: 416 tests, 100% (581 / 581);
- `npx tsx test/harness/ph2-timing.ts`: PASS (1,000 calls per class per repeat, 3 repeats);
- `npx tsx test/harness/rc18-self-check.ts`: 90 passed, 0 failed;
- the four judged latency runs above.

The private-terms grep prints nothing for the tracked files (the new test file included) or either commit message. There are no absolute local paths. The code-point scan of every added line shows only section signs and the box-drawing rules the test files already use. No latency harness file, limit, method or `stats.ts` was touched, no dependency was added, and no environment variable was introduced.

## 5. D-19-04 conformance

Board Q1 (b): "Only deployments with a rulebook or a risk engine need `journal.dir`; role-only deployments run as v1.1 did, say so at startup, and may opt in."

- **Run as v1.1 did.** A role-only deployment builds and writes no evidence record, and its stage 9 does nothing for a call with nothing to reserve, as in Phase 18 and v1.1. Its store holds only state an operation or a plan needs. Analytics keep 19-11's meaning (a call is an allowed, completed call whatever the tool answered; denials as 19-11 defines them, unknown names hashed under the content key), so `getAnalytics()` answers the same either way (ND-2).
- **Say so at startup.** `NO_JOURNAL_NOTICE` is printed exactly when the deployment keeps no evidence, from the same predicate.
- **May opt in.** A journal (`config.journal`) turns evidence on with no rulebook, unchanged.
- **Everything with a rulebook, a risk engine or a journal is unchanged**, and so is every deployment over the test-only store. Their records' content and format are as before.
- **What a role-only deployment no longer does** (Phase 19 behaviour that D-19-04 excludes):
  - writes `authorized`, `completed`, `denied`, `plan`, `approval`, `dead_letter` or `clock` records;
  - refuses a direct call as `record_too_large` (only its record could be too large);
  - grows its heap by about 4 KB per call.
  
  `metrics().records` stays zero for it, which is correct: no record was committed.

## 6. For the CTO

1. **An injected store counts as the journal.** I read "a rulebook, a risk engine or a journal, including the test-only store" as: the injected store (`assemble`'s internal `store`, which tests use in place of `config.journal`, and which already excludes `config.journal`) keeps evidence. Production cannot inject a store, so this only decides what tests see. It is why only EVD-8 (wrap, build) changed. The alternative, where an injected store with no rulebook keeps no evidence, would turn 13 tests in four files (EVD-5, EVD-7, EVD-8, lone-surrogates, identity-surrogates) into role-only tests. Keeping their evidence would then need a risk engine, which changes their records' `facts` (a call the engine reads carries `cumulative`), as I found when trying it. **Decision:** keep this reading, or the alternative.
2. **Docs, outside this fix's files**, carried to 19-18:
   - `docs/analytics.md` (line 5, "calls and denials are read from MCPack's evidence records"; line 169);
   - CHANGELOG upgrade notes (line 120, "One per `completed` evidence record").
   
   They should say that a role-only deployment counts calls and denials at the decision itself, with the same meaning, and keeps no records (D-19-04). The CHANGELOG could also note that the 19-05 to 19-11 heap growth of role-only deployments never shipped.
3. **The residual of about 2 µs per call** is the lone-surrogate checks every deployment needs (section 3). I made no change for it.
4. **Observation, not changed (Phase 18 behaviour):** in a role-only deployment the hold sweep doesn't run (it starts only with a rulebook or a risk engine, as on `main`). So operation records of calls carrying MCPack's operation ID, and approved plans, are never deleted from the in-memory store; operation records have a `keepUntil` but nothing removes them. This is bounded by how often agents send operation IDs or declare plans, not by calls. It is worth a line in the phase gate or a Phase 20 carry.
5. **ADR change-log item** (D-19-37, no ADR edited), numbering left to 19-18: "Role-only deployments (no journal, no rulebook, no risk engine) build and write no evidence; analytics take each call and denial from the decision with 19-11's meaning (D-19-04). An injected test store stands in for the journal."
