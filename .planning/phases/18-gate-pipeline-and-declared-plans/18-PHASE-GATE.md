# Phase 18: Phase Gate Record

**Date:** 2026-12-09. **Branch:** `feature/18-21-close-out`, cut from `feat/18-gate-pipeline` at `65e0cbd`. **Node:** 22.23.3. **Plan:** 18-21 Task 1. Task 2 (private-content check, push, draft PR #3, CI, board) is the CTO's.

**Enforce mode needs Phase 19.** Phase 18's plans, holds, approvals and quotas keep their state in the `StateStore`, and the only store in this phase is in memory: per process, lost on restart, not shared between copies. Enforce mode with a rulebook or a risk engine therefore refuses to start outside MCPack's own tests (`MCPack: the in-memory state store is for tests only; enforce mode needs the durable journal (Phase 19).`; D-18-07, D-18-36, D-18-52; tests SS-7 and SS-7 (D-18-52)). No release cut from `main` between Phase 18 and Phase 19 can enforce, and the release guard below refuses to publish one.

## Local gate commands

All on Node 22.23.3, at the branch head before the judged latency run.

| Command | Result |
|---|---|
| `npm ci` | PASS: 0 vulnerabilities |
| `npm run typecheck` | PASS |
| `npm run typecheck:test` | PASS |
| `npm run build` | PASS |
| `npm run test:coverage` | PASS: 67 files, 3,079 tests; statements 99.83% (7,816 / 7,829), branches 98.76%, functions 99.6%, lines 100% |
| `npm --prefix packages/mcpack-oidc run typecheck` | PASS |
| `npm --prefix packages/mcpack-oidc run typecheck:test` | PASS |
| `npm --prefix packages/mcpack-oidc run test:coverage` | PASS: 5 files, 416 tests; statements 100%, branches 99.37%, functions 100%, lines 100% (unchanged) |
| `npm audit --omit=dev --audit-level=high` | PASS: 0 vulnerabilities |
| `node -e "process.exit(Object.keys(require('./package.json').dependencies\|\|{}).length)"` | PASS: core has zero runtime dependencies |
| `cmp README.md docs/docs.md` | PASS: identical |
| `npm run check:invisible` | PASS: 195 files clean |
| `npm_lifecycle_event=prepublishOnly node scripts/release-guard.mjs` | Refuses as required: exit 1, `MCPack release guard: package.json has "mcpack": { "enforceReady": false }, so publishing is refused. …` |
| `npx tsx test/harness/ph2-timing.ts` | PASS: 1,000 calls per class per repeat, 3 repeats; largest median gaps 0.11 µs (foreign) and 0.12 µs (compacted) against the 25 µs bar; A/A control clean |
| `npx tsx test/harness/rc18-self-check.ts` (no RC server running first) | PASS: 90 passed, 0 failed; no server process, directory or socket left |
| 18-21 Task 1's whole verify command | PASS: exit 0, and its output shows every step passed and the chain reached the guard's refusal (67 files, 3,079 tests, 99.83%; oidc 416 tests, 100%; 0 vulnerabilities; all 6 criteria and 40 IDs found) |
| Privacy: the private-terms check over `git ls-files` and every 18-21 commit message; no absolute local paths; no raw invisible characters | PASS: no output |

**Re-run after review round 1** (D-18-52 store guard, accuracy fixes; tree `d545a8d`, Node 22.23.3): the plan's whole verify command passes, checked by its output (67 files, 3,080 tests, statements 99.83% (7,816 / 7,829), branches 98.76%; oidc 416 tests, 100%; 0 vulnerabilities; every criterion and ID found; the chain reached the guard's refusal, which now names a rulebook or a risk engine). `npm run check:invisible`: 195 files clean. `ph2-timing`: PASS (largest median gap 0.13 µs, A/A control clean). `rc18-self-check`: 90 passed, 0 failed, nothing left. Privacy check over tracked files and every 18-21 commit message: no output. No judged latency rerun: the guard runs once per process in `assemble`, at startup, never on the call path, and no latency workload configures a risk engine.

## Judged latency (board method, D-18-47)

Run last, after every other gate passed, with no vitest or tsx process running: `npx tsx test/harness/latency-v2.ts --gated --reps 15`, Node 22.23.3, tree `0cfec6e`, 2026-12-09 06:43–06:52 UTC, 90 runs on protocol 2026-07-28, 1-minute load 0.41 at the start (highest sampled during the run 1.35). Details in [18-LC-latency.md](18-LC-latency.md), third full run.

| Workload | N | HL (ms) | 95% CI (ms) | Limit (D-18-47) | Verdict | Pre-close, 973d772 |
|---|---|---|---|---|---|---|
| With a plan (Gp′ − B1′) | N=1 | 1.241 | 1.206–1.267 | 1.5 ms | PASS | 1.288 |
| With a plan (Gp′ − B1′) | N=32 | 15.372 | 15.006–15.760 | 20 ms | PASS | 15.882 |
| Without a plan (G0′ − B1′) | N=1 | 0.730 | 0.695–0.751 | 1 ms | PASS | 0.757 |
| Without a plan (G0′ − B1′) | N=32 | 0.713 | 0.232–1.024 | 2 ms | PASS | 0.901 |

Result: PASS, all four. Against the pre-close run, the clock change is neutral or faster: lower in every cell read as estimates; read as upper bounds, lower in three cells and 0.12 ms higher in the no-plan N=32 cell, whose interval is wide in every run and which sits at about half its limit.

## Release guard

- `scripts/release-guard.mjs` runs first in `prepublishOnly` (`node scripts/release-guard.mjs && npm run typecheck && npm run build && npm test`). It reads `package.json` in the working directory and passes only when `"mcpack": { "enforceReady": true }`.
- `package.json` now carries `"mcpack": { "enforceReady": false }`. Phase 19 sets it to `true` with the durable journal. The version stays 1.1.1; no dependency changed.
- `false` is refused with one `MCPack release guard: …` line on stderr and exit 1. A missing or non-boolean field, or a `package.json` it can't read, is refused too (fail closed).
- `test/release-guard.test.ts` (13 cases) runs the script against temporary `package.json` copies: `false` refused, `true` passes, every other shape refused, and the repository's own `package.json` refused with the guard first in `prepublishOnly`.
- `npm publish --dry-run` on this branch stops at the guard (exit 1). The guard can't stop `npm publish --ignore-scripts`: the board's publish checkpoint stays the control. CHANGELOG: "No build before Phase 19 can enforce".

## Success criteria evidence

| Criterion | Evidence |
|---|---|
| Success criterion 1 (determinism; plans required, bounded and secret) | `test/pipeline.test.ts` PL-1 (seeded 600-case property test over two separately built pipelines: same inputs, same outcome and rules fired), PL-2; `test/risk-engine.test.ts` RE-5 (determinism property test); `test/plan-hints.test.ts` PH-1, PH-3, PH-4; `test/declare-intent.test.ts` PH-2 (text and shape), PH-5, plan checks 2 to 5, DI-8 to DI-10, TM-19; `test/admission.test.ts` PH-5 (extended), DI-5; `test/split-action.test.ts` SP-1 to SP-4, GN-2, GN-3 (SP-4 also in `rulebook`, `plan-targets`); `test/plan-targets.test.ts` PT-1 to PT-3; caps secret (D-18-41): `test/pipeline.test.ts` R1-A-7, `test/run-on-approval.test.ts` "check 6 … (D-18-41)"; PH-2's timing class: `test/harness/ph2-timing.ts` (CI job `ph2-timing`; local run above) |
| Success criterion 2 (atomic quotas, caps across plans, timeouts stay charged) | `test/reservation.test.ts` QU-1 (100 concurrent calls against a quota of 10 give exactly 10 allowed calls and 10 effects, at the pipeline and through `createGate`), QU-2 (rolling cap across plans and OAuth clients), QU-3 (an upstream timeout after success leaves the quota reserved), QU-4, QU-5, GN-7; `test/split-action.test.ts` SP-2 (20 parallel calls on one target: 1 allowed, 19 held); `test/support/store-contract.ts` SS-1, SS-4, SS-5 (100 concurrent compare-and-set increments), run by `test/state-store.test.ts`; `test/run-on-approval.test.ts` RA-2 (a run that times out stays charged) |
| Success criterion 3 (raw input refused first; canonical forwarding) | `test/raw-scan.test.ts` RS-1 to RS-4, RS-7, FU-06, "ADR-003 test 7 over both transports" (seven fuzz cases on stdio and HTTP), AV-4; `test/stdio-edge.test.ts` and `test/http-edge.test.ts` AV-4; `test/canonical.test.ts` RS-5 (type-confusion table: string numbers, NaN, negatives, unsafe integers), RS-6 (seeded 500-case property test), RA-11, CB-6; `test/pipeline.test.ts` PL-3 (the forwarded payload is the canonical form, byte for byte, without reserved names), PL-5; `test/proxy.test.ts` RA-11 (proxy) |
| Success criterion 4 (approvals, run once, check-back, dead letters) | `test/approval.test.ts` AP-1 to AP-5, AP-8, AP-9, AP-11, AP-13 to AP-16, FU-16; `test/approver-api.test.ts` AP-6, AP-10 (single copy), AP-12; `test/identity-approver.test.ts` AP-6, AP-16; `test/holds.test.ts` AP-7, H-3, H-5, H-13, RA-10; `test/cli-approve.test.ts` AP-12, CLI-1 to CLI-4; `test/run-on-approval.test.ts` H-1, H-2, H-4, H-8 to H-12, RA-1 to RA-3, RA-5, RA-6, RA-8, RA-9, RA-12(a), FU-11, GN-4; `test/check-back.test.ts` CB-1, CB-2, CB-4, CB-5, CB-6, H-7; `test/mrtr.test.ts` CB-3; `test/seal.test.ts` RA-7, RA-13 (single copy); `test/proxy.test.ts` RA-11 (proxy), RD-11; `test/dead-letter.test.ts` RD-1 to RD-16 (Phase 18 forms). The restart and two-copy forms (H-6, RA-4, RA-12(b), AP-10's two-copy form, RA-1's cross-copy part, RD-7 to RD-10's restart forms) are Phase 19's, below |
| Success criterion 5 (approver view, scoped signed events, admission under flood) | `test/hold-view.test.ts` VW-1, VW-2, HV-1, FU-09 (mixed-script flag); `test/holds.test.ts` VW-3 (deny part); `test/rulebook.test.ts` VW-3 (startup part); `test/display.test.ts` SE-3, SE-4; `test/hold-events.test.ts` EV-1, EV-2 and the scoped-subscriber cases; `test/hold-events-served.test.ts`; `test/approval-connector.test.ts` AC-1 to AC-4, TM-66; `test/admission.test.ts` FL-1, FL-2 (bounds stated before each run). FL-3 (across restarts) is Phase 19's |
| Success criterion 6 (latency CI on 2026-07-28; zero runtime dependencies) | `test/latency-gated.test.ts` LC-1 to LC-4; CI job `latency` (`--gated --reps 15 --limits ci`, blocking past the runners' ceilings, D-18-48) and the `zero-runtime-deps` step in `core`; the judged run on the board's machine (D-18-47) above and in [18-LC-latency.md](18-LC-latency.md); the zero-dependency check above. ADR-002 line 1's limits for plan-gated calls were set by the board on 2026-12-08 (ADR-002 decision 6): with a plan 1.5 ms (N=1) and 20 ms (N=32), without a plan 1 ms and 2 ms |

## Requirements (35) and Phase 19 deferrals

Product requirements:

| ID | Plan | Evidence |
|---|---|---|
| REQ-v2-decision-pipeline | 18-07 | `test/pipeline.test.ts` PL-1 to PL-5; `test/plan-hints.test.ts` PH-1, PH-3, PH-4; `test/call-tool.test.ts` CT-4, DI-2 (direct and `call_tool` on one path) |
| REQ-v2-risk-engine | 18-06 | `test/risk-engine.test.ts` RE-1 to RE-7 (fail closed on throw, timeout or malformed output; critical never allows; determinism); PL-2 (the engine is never asked after an earlier refusal) |
| REQ-v2-declare-intent | 18-08 | `test/declare-intent.test.ts` DI-1, DI-3, DI-4, DI-8 to DI-10, TM-19, PH-2, PH-5; `test/call-tool.test.ts` DI-2; `test/admission.test.ts` DI-5 to DI-7 |
| REQ-v2-rolling-caps | 18-09 | `test/reservation.test.ts` QU-2 (across plans and OAuth clients, window rollover, role-limited caps), QU-1, GN-7; `test/split-action.test.ts` SP-1 to SP-3; `test/rulebook.test.ts` R1-C-10 (at most 8 rolling caps per tool) |
| REQ-v2-forward-canonical | 18-01, 18-07 | `test/pipeline.test.ts` PL-3; `test/canonical.test.ts` RS-5, RS-6, RA-11, CB-6; `test/proxy.test.ts` RA-11 (proxy) |
| REQ-v2-direct-call-reconcile | 18-09 | `test/reservation.test.ts` QU-3 (a timeout stays reserved), QU-4 (a late result settles it; a retry by operation ID returns it with one effect); `handlerTimeoutMs` (default 30 s) for tools with a rulebook entry |
| REQ-v2-proxy-upstreams | 18-18 | `test/proxy.test.ts` PX-1 to PX-5 (PX-4: an HTTP upstream is refused; PX-5: a secret in the parent environment never reaches the upstream), RA-11, RD-11; `docs/proxy.md` |
| REQ-v2-mrtr-optional | 18-17 | `test/mrtr.test.ts` MR-1 to MR-4, CB-3, TM-30, TM-33; 18-20 RC-3 (Claude Code, one Accept) |
| REQ-v2-dev-approver | 18-13, 18-16 | `test/cli-approve.test.ts` CLI-1 to CLI-4, AP-12; `test/approver-api.test.ts` AP-12; 18-20 RC-1 to RC-3 (approved with `mcpack-approve`, `approverKind` static) |
| REQ-v2-latency-cpu-ci | 18-19 | `test/latency-gated.test.ts` LC-1 to LC-4; CI job `latency`; [18-LC-latency.md](18-LC-latency.md) (the judged run above) |

Security requirements:

| ID | Plan | Evidence |
|---|---|---|
| R-2 | 18-02, 18-09 | `test/support/store-contract.ts` SS-1, SS-4, SS-5 (via `test/state-store.test.ts`); `test/reservation.test.ts` QU-1; `test/run-on-approval.test.ts` RA-1 (two approvers and 100 concurrent check-backs: one upstream effect); `test/approver-api.test.ts` AP-10 (single copy). Durable across restarts and copies: Phase 19 |
| R-4 | 18-07, 18-08 | `test/plan-hints.test.ts` PH-1, PH-3 (no handle: `PLAN_REQUIRED`; a foreign handle reads as a garbage one); `test/declare-intent.test.ts` plan checks 1 to 5, PH-2 |
| R-5 | 18-08 | `test/declare-intent.test.ts` DI-8 to DI-10, PH-5 (only requested limits echoed); `test/plan-targets.test.ts` PT-1 to PT-3; `test/run-on-approval.test.ts` H-4 (a plan bound to its policy hash) |
| R-6 | 18-10, 18-11 | `test/holds.test.ts` H-3, H-5 (a hold expires no later than its plan), H-13; `test/run-on-approval.test.ts` H-1, H-2, H-4, H-8 to H-12; `test/approval.test.ts` AP-8 to AP-11 (one decision, single-use grant) |
| R-7 | 18-01, 18-07 | `test/pipeline.test.ts` PL-4 (startup refuses `plan_handle` and `hold_id` in build and wrapped schemas); `test/canonical.test.ts` RA-11, CB-6 (stripped); `test/declare-intent.test.ts` DI-4 (`search_tools` advertises `plan_handle`) |
| R-9 | 18-06, 18-07 | `test/plan-hints.test.ts` PH-1, PH-3, PH-4 (every hint one of the fixed texts plus a decision ID); `test/declare-intent.test.ts` PH-2, PH-5, TM-19; `test/admission.test.ts` DI-5; `test/pipeline.test.ts` R1-A-7 (caps secret, D-18-41) |
| R-15 | 18-02, 18-10, 18-11 | `test/run-on-approval.test.ts` H-2, H-4, RA-6 (the run charges only the hold's plan); `test/holds.test.ts` duplicate holds per plan (20 concurrent identical calls give one hold), H-3, H-5 |
| R-16 | 18-01 | `test/raw-scan.test.ts` RS-1 to RS-4, RS-7, FU-06, ADR-003 test 7 on stdio and HTTP, AV-4; `test/canonical.test.ts` RS-5, RS-6; `test/stdio-edge.test.ts`, `test/http-edge.test.ts` AV-4 |
| R-22 | 18-11 | `test/run-on-approval.test.ts` RA-1 to RA-3, RA-5 (records durable before dispatch), RA-6, RA-8 (runs as the original caller), RA-9, RA-12(a), H-1 to H-12 (single copy); `test/approval.test.ts` AP-14 (caller status); `test/seal.test.ts` RA-7, RA-13 |
| R-23 | 18-05, 18-10, 18-12 | `test/seal.test.ts` SE-1, SE-2, RA-7, RA-13 (single copy); `test/holds.test.ts` RA-10; `test/run-on-approval.test.ts` RA-6, RA-9; `test/dead-letter.test.ts` RD-9, RD-14. Durable form: Phase 19 |
| R-24 | 18-10, 18-12 | `test/check-back.test.ts` CB-1, CB-2, CB-4 to CB-6, H-7; `test/mrtr.test.ts` CB-3; `test/dead-letter.test.ts` RD-3 |
| R-25 | 18-11, 18-13, 18-15 | `test/approval.test.ts` AP-1 to AP-5, AP-8, AP-9, AP-11, AP-13 to AP-16; `test/approver-api.test.ts` AP-6, AP-10, AP-12; `test/identity-approver.test.ts` AP-6, AP-16; `test/holds.test.ts` AP-7; `test/hold-view.test.ts` VW-1, VW-2, HV-1, FU-09; `test/approval-connector.test.ts` AC-1 to AC-4 |
| R-26 | 18-14, 18-15 | `test/hold-events.test.ts` EV-1, EV-2 and the scope cases; `test/hold-events-served.test.ts`; `test/approval-connector.test.ts` AC-3, TM-66 |
| R-27 | 18-11, 18-13, 18-16 | `test/approval.test.ts` AP-1 (a 4 KiB attestation recorded unchanged; other characters `attestation_invalid`, over 4 KiB `attestation_too_large`); `test/approver-api.test.ts` (400 and 413 statuses); `docs/approvals.md` ("Attestations") |
| R-28 | 18-12 | `test/dead-letter.test.ts` RD-1 to RD-16 (RD-15, RD-16: override and proof); `test/run-on-approval.test.ts` RA-2, RA-12(a); `test/proxy.test.ts` RD-11 |
| R-31 | 18-01, 18-11, 18-18 | `test/canonical.test.ts` RA-11 (caller `mcpack/*` keys removed); `test/proxy.test.ts` RA-11, RD-11; `test/dead-letter.test.ts` RD-11 (RT-11: no idempotency key derivable from its hold ID) |
| R-32 | 18-08, 18-10 | `test/admission.test.ts` FL-1, FL-2, DI-5 to DI-7, PH-5 (extended); `test/holds.test.ts` the pending-hold limit |
| R-35 | 18-06, 18-08, 18-09 | `test/plan-targets.test.ts` PT-1 to PT-3; `test/split-action.test.ts` SP-1 to SP-4, GN-2; `test/rulebook.test.ts` RB-17, SP-4, GN-5, GN-6; `test/declare-intent.test.ts` DI-10 |

Phase 17 follow-ups:

| ID | Plan | Evidence |
|---|---|---|
| FU-06 | 18-01 | `test/raw-scan.test.ts` FU-06 (escaped duplicate and prototype keys) |
| FU-09 | 18-05, 18-13 | `test/hold-view.test.ts` FU-09 (`mixedScript` fact in `HoldView`); `test/display.test.ts` (script grouping) |
| FU-10 | 18-05, 18-10 | `test/seal.test.ts` AV-1, AV-2, AV-3; `test/check-back.test.ts` CB-5 |
| FU-11 | 18-11 | `test/run-on-approval.test.ts` FU-11 (a re-dispatch excludes the hold's own executions from its cumulative re-check) |
| FU-12 | 18-08 | `test/admission.test.ts` DI-6 (`plan.unused_burst` evidence and metric) |
| FU-13 | 18-11, 18-21 | Documented, no code change (D-18-12): CHANGELOG upgrade notes "Approved holds re-check strictly (FU-13)" and `src/approvals/run.ts` check 7. Behaviour: `test/run-on-approval.test.ts` H-12 ("other rules or another role → rules_changed"; "fired rules grew → rules_changed") |
| FU-16 | 18-06, 18-08 | `test/admission.test.ts` DI-7 (FU-16); `test/rulebook.test.ts` FU-16; `test/approval.test.ts` FU-16 (per-role `aboveCapPerDay`) |

Phase 19 deferrals (restart and two-copy forms, proven on the file store; REQUIREMENTS.md mapping notes, ROADMAP Phase 19 success criterion 2):

| Test | Phase 18 form | Phase 19 form |
|---|---|---|
| H-6 | none (a restart test) | a hold and its sealed request survive a restart |
| RA-4 | none (a restart test) | a run on approval across a crash |
| AP-10 | passes, single copy: two approvers at once, one decision (`test/approver-api.test.ts`) | two copies of one deployment |
| RA-12(b) | RA-12(a) passes (`test/run-on-approval.test.ts`) | the cross-copy late result |
| FL-3 | FL-1, FL-2 pass | admission limits across restarts |

## ADR-004 change log for Phase 20

No ADR was edited in Phase 18 (D-18-14). The Phase 20 revision takes these items, from `18-CONTEXT.md`:

1. Decision 5 / `RESERVED_TOOLS`: `declare_intent` reachable through `call_tool` (D-18-01); `notifications/tools/list_changed`.
2. New config `holdPrompt: 'none' | 'mrtr'` and the MRTR elicitation schema (D-18-02, D-18-06); the prompt's `requestState` expires with its hold (18-17).
3. New `KeyProvider`, `KeyRing`, `KeyPurpose` types; `keys` config (D-18-03; 18-03 adds `KeyEntryConfig`, `KeyRingConfig`, `DeploymentKeysConfig` and the key check value).
4. New `Rulebook`, `ToolRule`, `Condition`, `ArgPath` and related types (D-18-04, D-18-29).
5. New `ApprovalConnector` interface and helper (D-18-05).
6. `upstreams` config type for proxy mode (D-18-09).
7. `mixedScript` fact name in `HoldView` facts and the `plan.unused_burst` evidence rule (D-18-12).
8. Named-pipe listener deferred (D-18-11); decision 10's wording needs a note.
9. Fields the in-memory `StateStore` proved missing: store-assigned sequence numbers (`CommitResult` returning `seq`), named conflict codes, the store's gate clock (18-02).
10. `createMCPackServer` returns a Promise (D-18-28).
11. `hold.targetPattern` removed before coding; replaced by `hold.when` (D-18-29, G6).
12. G1: `PlanRequest`, `Limits`, `PlanView`, `PlanContext.caps` and `PlanResult.approved` become per tool (`limits?: { [tool]: { max_calls?, max_measure? } }`).
13. G3/G5: composite and per-element targets; cumulative counters per element; `CallContext.target` an array; composite plan targets as `string[]` (D-18-35).
14. G8: a tool without a target keeps its usage window per (person, tool).
15. G11: failure handling reads `sideEffects`; `sideEffects: 'none'` never makes a dead letter.
16. Renames: `max_amount` → `max_measure`, `Limits.amount` → `measure`, `chargedInWindow` → `usedInWindow`, `chargedAt` → `reservedAt`, `budgetKey` → `quotaKey`, ADR-003 §4 "Budgets" → "Quotas", and the related ADR-003/ADR-004 text.
17. Upstream env: `upstreams[].env: string[]` (D-18-30).
18. D-18-32..35: `Condition.canonicalise`, `notExists`, absent-pointer semantics, `planApproverRole`, per-part composite patterns.
19. D-18-51 (gate time): `EvidencePhase` gains `'clock'`; `EvidenceRecord.clock?`; `ApprovalRefusal` and `DeadLetterRefusal` gain `'clock_unavailable'` (decision 10's 503 list); the fixed wire text `CLOCK_UNAVAILABLE` (decision 1; ADR-003 §1, stage 6); `CommitBatch.notAfter`'s doc names D-18-51.

**ADR-001 (RT-20), rewritten in Phase 20 (D-18-51):** the gate's time is the system clock in whole milliseconds, never below the highest time the gate has used or read (its high-water mark); no monotonic carry. A backward step of more than 5 s raises the clock alarm (log, metric, evidence record) and refuses time-sensitive actions until the clock catches up; within 5 s the time holds at the mark. RT-20's "a step either way is logged" becomes "backward steps only": without a reference clock a forward step can't be told from real time, and it can only age plans and holds early, which fails closed.

Each plan summary lists its own change-log entries in detail (types, store keys, evidence rule names, internal surfaces): 18-02, 18-03, 18-05 to 18-18, 18-22, R1-A, R1-B, R1-C and `18-CLOCK-SUMMARY.md` (18-01, 18-19, 18-20 and P1 have none). Two more Phase 20 items: move `HashAlg`, `Digest`, `KeyedDigest`, `SealedBlob` (`src/crypto/`) and the store types (`src/state/store.ts`) into `contracts.ts`; record the negotiated protocol version in MCPack's own transports instead of the SDK's deprecated `Server.getNegotiatedProtocolVersion()` (MR-4). ADR-003 notes: D-18-37's split between always-on and full-strict argument parsing (§5a); a pending MRTR retry answers `HeldResult` (§5.9).

## Real-client run (18-20, board-operated, 2026-12-09)

Scenario: declare a plan, deploy to staging (runs), deploy to prod (held by `deploy.prod`), approve with `mcpack-approve` as `release-manager` (static, not a self-approval), MCPack runs it once, the agent's check-back gets the stored result. Full runbook and log notes: [18-RC-real-clients.md](18-RC-real-clients.md).

| Case | Client | Protocol | Result |
|---|---|---|---|
| RC-1 | Claude Code 2.1.337, held calls answered with a `hold_id` | 2026-07-28 | PASS |
| RC-2 | Claude Desktop (Windows, server in WSL), `hold_id`, `--private-socket` | 2025-11-25 | PASS |
| RC-3 | Claude Code 2.1.337, MRTR hold form, one Accept | 2026-07-28 | PASS |
| RC-4 | Claude Desktop with a stale Phase 17 tool list | n/a | WAIVED (board, D-18-50): a stale list arises only when an existing deployment upgrades; the upgrade notes tell users to refresh clients |

Findings and their dispositions:

| # | Finding | Disposition |
|---|---|---|
| 1 | Fractional-millisecond timestamps from the gate clock | Fixed 2026-12-09 (`8d6da74`, `2906408`, merged `858fb3a`): the gate clock reads whole milliseconds |
| 2 | The gate clock ran ahead of real time on WSL2 (monotonic term) | Fixed by D-18-51 (board, 2026-12-09; merged `f9d8737`): system clock, high-water mark, 5 s backward-step alarm. ADR-001 RT-20 rewrite in Phase 20; Phase 19 carry in STATE.md |
| 3 | After an MRTR approval the model never sees the hold, and told the user prod "wasn't held" | Board, later: option of a short line in the result of a call that ran after approval. CHANGELOG known limit; MCPack's evidence is the record |
| 4 | Claude Desktop runs two instances of one stdio server; one default approver socket; holds split per process | Phase 19 (shared durable store, listener duty lock). CHANGELOG known limit warns stdio deployments with an approver listener |
| 5 | A placeholder `<hold_id>` pasted into bash was read as a redirection | Process: runbooks give commands with real values filled in |
| 6 | This Desktop build keeps its config under `%LOCALAPPDATA%\Claude-Data\<package>\` | Recorded in the runbook; no code change |

## Board-visible items (for Task 2)

Each needs the board's explicit OK before release (`18-CONTEXT.md`).

| # | Item | Status |
|---|---|---|
| 1 | **Upstream env** (18-18): a proxy upstream gets `PATH` plus only the variables named in `upstreams[0].env`; nothing else, not even `HOME` | Decided 2026-12-07 (D-18-30); built (PX-3, PX-5); documented in `docs/proxy.md`, with Windows notes and the lowercase-name limit |
| 2 | **Async startup**: `createMCPackServer` returns a Promise (18-22) | Approved 2026-12-07 (D-18-28); in the CHANGELOG upgrade notes |
| 3 | **The `mcpack-approve` bin** in the published package (18-16) | Built (`package.json` `bin`); verified approver tokens or the developer approver's static token, from `--token-file` only. Residual risk T-18-16-01 / TM-64: any process of the same OS user, including an agent that can run commands, can read the token file and approve its own holds; documented in `docs/approvals.md` and the CHANGELOG. Needs the board's OK **Approved by the board 2026-12-09** (ship with the TM-64 risk documented; static token off by default). |
| 4 | **New public exports** | Functions and classes: `createMCPackProxy`, `configKeyProvider`, `fileKeyProvider`, `verifyHoldWebhook`, `createApproverClient`, `ApproverClientError`, `runApprovalConnector`. Types: `MCPackProxyConfig`, `UpstreamConfig`, `ApproverListenerOptions`, `MCPackApproverListener`, `DeveloperApproverConfig`, `HoldEventsConfig`, `HoldEventWebhookConfig`; the key types (`KeyPurpose`, `KeyRing`, `KeyProvider`, `KeyEntryConfig`, `KeyRingConfig`, `DeploymentKeysConfig`, `FileKeyProviderOptions`); the rulebook and risk-engine types (`Rulebook`, `ToolRule`, `TargetRule`, `HoldRule`, `Condition`, `ConditionOp`, `ArgPath`, `CanonicaliseStep`, `PlanCaps`, `RollingCap`, `AdmissionLimits`, `RiskEngine`, `Decision`, `Outcome`, `Severity`, `RuleHit`, `Limits`, `CallContext`, `PlanContext`, `PlanRequest`, `PlanView`); the approval types (`ApprovalQueue`, `ApprovalDecisionRequest`, `ApprovalDecisionResponse`, `ApprovalRefusal`, `HoldStatement`, `PlanScope`, `SignedAction`, `CallerStatusCheck`, `HoldRefusal`, `HoldStatus`, `HoldView`, `Requester`, `DeadLetterView`, `DeadLetterAction`, `DeadLetterActionResponse`, `DeadLetterRefusal`, `ExecutionRecord`, `ExecutionErrorClass`, `ProofVerifier`); the event and connector types (`HoldEvent`, `HoldEventType`, `HoldEventSubscriber`, `HoldWebhookHeaders`, `HoldWebhookRejection`, `VerifyHoldWebhookOptions`, `VerifyHoldWebhookResult`, `ApproverClient`, `ApproverClientOptions`, `ApproverClientErrorCode`, `ApprovalConnector`, `ApprovalConnectorContext`, `ApprovalConnectorDecision`, `ApprovalConnectorReceiver`, `ApprovalConnectorReceiverOptions`, `RunApprovalConnectorOptions`). Also `MCPackServer.createApproverListener`, `MCPackHandle.approvals`, eight `MCPackConfig` keys (`keys`, `rulebook`, `riskEngine`, `callerStatus`, `proofVerifiers`, `developerApprover`, `holdEvents`, `holdPrompt`) and the handler-context run fields. Checked against `git diff main -- src/index.ts`. **Approved by the board 2026-12-09.** |
| 5 | **The approver Unix socket** (18-13): an authenticated listener at `<os tmpdir>/mcpack-<uid>/approver.sock` in a `0700` directory; loopback TCP only when asked for; POSIX only | Built. **Approved by the board 2026-12-09.** |
| 6 | **Outbound webhook calls** for hold events (18-14, 18-15) | Built; switched on only by `config.holdEvents.webhooks` (`https:`, or `http:` to a loopback host; signed with the `webhook` key). **Approved by the board 2026-12-09.** |
| 7 | **Release guard** against publishing an enforce-capable build before Phase 19 | Built in 18-21 (above) with the CHANGELOG note. **Approved by the board 2026-12-09.** |

## Notes for the CTO

- **Store-guard scope: fixed, D-18-52** (review round 1, `9e2500d`, `bab1c20`). The guard checked for a `rulebook` only, so a build-mode server with a `riskEngine` and no rulebook started in enforce mode and held a call in the per-process memory store (checked end to end before the fix). The CTO's decision D-18-52 makes the guard refuse enforce mode on the memory store when either is present, with the same refusal text; `assemble` passes `config.riskEngine`. Test SS-7 (D-18-52) in `test/state-store.test.ts` covers the guard directly, through `assemble` and through `createMCPackServer`, and fails without the fix. Changed existing test: `test/risk-engine.test.ts` "config.riskEngine: a pluggable engine is accepted at startup; a malformed one is refused" now starts each deployment on its own test-only store. The guard runs once per process in `assemble`, never on the call path, so the judged latency run stands. D-18-52 is for the CTO to add to `18-CONTEXT.md`.
- **Stale TSDoc: fixed in review round 1.** `TargetRule.each` in `src/rulebook/types.ts` said "more than 256 elements"; it now says 130 (`MAX_TARGET_ELEMENTS`, R1-C-10), matching the code and the CHANGELOG (comment only).
- **Tool names over 128 bytes:** documented as a known limit; the startup warning the carry list suggested needs a `src/` change (STATE.md, Later).
- **The plan's verify command can't fail on a gate.** It ends `… && node scripts/release-guard.mjs; test $? -ne 0`, so a gate that fails earlier also leaves `$?` non-zero and the command exits 0. This run was checked by its output (above). Suggested form: `… && grep -q 'Phase 19' … && ! node scripts/release-guard.mjs` (18-21-PLAN.md is not in this plan's files).
- **Stale two-tool wording: fixed in review round 1.** `docs/analytics.md` and `docs/semantic-search.md` now say `tools/list` returns `search_tools`, `declare_intent` and `call_tool`.
- **ROADMAP and Phase 17 requirements: updated in review round 1.** The ROADMAP ticks plans 18-01 to 18-20 and 18-22 (18-21 stays open until Task 2), its Progress row reads "21/22, Complete; awaiting board merge of PR #3", and the Phase 18 line is marked complete pending board merge; the success criteria are a numbered list with no boxes. `REQUIREMENTS.md` ticks the Phase 17 items `17-PHASE-GATE.md` records as met (REQ-v2-runtime-floor, REQ-v2-v1-compat, REQ-v2-latency-remeasure, R-1, R-8, R-11, R-21, R-36, FU-01, FU-02, FU-03, FU-05, FU-18, FU-19) and lists the 14 product requirements it doesn't name, and FU-04 (waived), as unticked. `18-21-SUMMARY.md` is the plan's output after Task 2.

## MCP tasks revisit triggers (checked at this close, CTO, 2026-12-09)

`.planning/MCP-TASKS-FOR-HOLDS.md` asks the CTO to check its triggers at each phase close. None fired: Claude Code 2.1.337 and Claude Desktop advertised no tasks extension in the 18-20 run (their capabilities were roots, elicitation and extensions with elicitation only), `@modelcontextprotocol/*` 2.4.0 has no tasks runtime, Phase 20 has not started, and there are no user reports. No action.

## CI run

- **Private-content check** (CTO, 2026-12-09): the private-terms grep over every tracked file, every commit message on the branch and the PR body printed nothing; no absolute local paths in the diff.
- **Board (2026-12-09):** items 3 to 7 approved and PR #3 approved for merge once the final CI run is green; final head CI run 48250258840 green on all 10 jobs.
- **Push:** `feat/18-gate-pipeline` at `11b4075` (merge of 18-21 plus the CTO's D-18-52 and records commit), PR #3 (draft until the board approves).
- **CI run 48248931513** (created 2026-12-09T07:04:47Z), all 10 jobs green: core (Node 22.13.0), core (Node 22), `ph2-timing` (PH-2 timing class), `latency` (gated, board method), core vs SDK 2.x floor, core vs SDK 2.x latest 2.x, SDK 1.x clients floor 1.0.0 vs core, SDK 1.x clients latest 1.x vs core, `mcpack-oidc`, `mcpack-embeddings`.
