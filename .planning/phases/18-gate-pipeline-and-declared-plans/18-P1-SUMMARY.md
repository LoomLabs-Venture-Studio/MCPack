---
phase: 18-gate-pipeline-and-declared-plans
plan: P1
status: complete
decisions: [D-18-46]
---

# P1 Summary: performance plan (after review round 1)

Branch `fix/18-p1-perf`, from `feat/18-gate-pipeline` at 2eef664. One commit per item, in the plan's order. The limits, the workload, the harness and the board's method are unchanged.

## How it was measured

The probe's driver (its `bench.mts` method: one variant per process, the harness's own builders and closed loop, 2,000 warm-up and 20,000 measured calls in one loop, CPU over the whole loop), plus the bytes allocated per measured call (heap growth between GCs, from `v8.GCProfiler`). Median of 3 processes per cell, Node 22.23.3, the board's machine. Each item was measured on its own commit after the one before it; the final table is a fresh interleaved run of the branch head and the last commit. Not the board's paired method: N=1 p99 moves by about ±0.06 ms between runs of unchanged code (B1′, unchanged code, ranged 0.62 to 0.76 ms at N=1 and 5.2 to 6.2 ms at N=32 across this work), so read small p99 deltas as noise.

## Final: the branch head (2eef664) against P1 (fdf4a7c)

Interleaved in one session: per repetition, every cell of one tree then the other, the order alternating; median of 3 processes per cell. p50 and p99 in ms, CPU in ms per call, KiB allocated per measured call.

| Variant | N | p50 head → P1 | p99 head → P1 | CPU/call head → P1 | KiB/call head → P1 | Refused (N=32) |
|---|---|---|---|---|---|---|
| B1′ | 1 | 0.096 → 0.096 | 0.618 → 0.707 | 0.180 → 0.180 | 137.2 → 137.3 |  |
| B1′ | 32 | 2.096 → 2.136 | 5.233 → 6.143 | 0.126 → 0.132 | 136.3 → 136.3 |  |
| G0′ | 1 | 0.202 → 0.173 | 1.609 → 1.473 | 0.290 → 0.256 | 160.9 → 153.9 |  |
| G0′ | 32 | 2.976 → 2.838 | 7.223 → 7.075 | 0.164 → 0.157 | 159.8 → 152.9 |  |
| Gp′ | 1 | 0.405 → 0.366 | 2.161 → 1.983 | 0.514 → 0.468 | 242.6 → 221.8 |  |
| Gp′ | 32 | 58.673 → 14.417 | 73.245 → 21.463 | 1.811 → 0.527 | 1177.3 → 222.2 | 186 → 0 |

Medians of p99 minus B1′'s from the same run (informational; the verdict is the board's paired method, which the CTO runs):

| | N=1 head → P1 | N=32 head → P1 |
|---|---|---|
| G0′ − B1′ | 0.991 → 0.766 | 1.990 → 0.932 |
| Gp′ − B1′ | 1.543 → 1.276 | 68.012 → 15.320 |

Both gated limits (1 ms at N=1, 2 ms at N=32) still look out of reach, as the probe predicted: at N=1 Gp′'s p99 is still about 1.3 ms over B1′'s, and at N=32 one person's calls now run one at a time, so p99 is about 32 × Gp′'s CPU per call (0.53 ms).

**Quick harness.** `npx tsx test/harness/latency-v2.ts --gated --quick` on fdf4a7c (Node 22.23.3) exits 0 with no failed call (at the branch head it exited 1, "call N failed", on `quota.contention`). Quick run, not judged: Gp′ p99 1.98 ms at N=1 and 29.3 ms at N=32.

## Items

The tests of P1-1, P1-3, P1-4, P1-5, P1-6 and P1-7 fail on the code before their item (P1-1's on 2eef664). P1-2, P1-8 and P1-9 change no behaviour: their tests pin what must stay the same, and pass on both sides.

| ID | Commit | What changed | Tests | Measured (vs the item before) |
|---|---|---|---|---|
| P1-1 | ad9051f | **Per-person reservation queue** (D-18-46), `stages.ts`. A call whose tool reserves against counters the person's other calls share (it needs a plan, keeps a cumulative window for its approval threshold, or has a rolling cap for the caller's role) takes the person's turn (`userKey`, in memory) before the stage-6 plan check and gives it back after the stage-9 reservation commit, before hold admission and before dispatch, and in a `finally`, so a refusal or a throw gives it back too. Turns go in arrival order (`ReservationQueue`, one per pipeline; an entry exists only while a call has the turn). Other calls and other people never wait. The compare-and-set retry loop (64 attempts) stays, for writers in other processes. Past `MAX_QUEUED_PER_PERSON` = 256 waiting calls, the generic refusal at stage 6, evidence rule `quota.queue_full`. | `reservation.test.ts` P1-1: through the default gate with the workload's rule, 32 concurrent calls by one person on one plan all run, usage counted exactly 32 times (plan, window, rolling cap), and no commit conflicts (496 before); a burst of `MAX_RESERVE_ATTEMPTS` + 32 calls, none refused (32 refused `quota.contention` before). Queue full at 256 waiting, with another person and a call with nothing shared running meanwhile, and the queue empty after. A hanging tool run, a slow hold admission, a refusal and a thrown plan lookup never hold the turn; the queue empties. The queue's own order. | Gp′ N=32: p50 58.7 → 16.3 ms, p99 75.6 → 22.7 ms, CPU 1.83 → 0.58 ms/call, 1,170 → 243 KiB/call, refusals 186 → 0. Nothing else moved. |
| P1-2 | 3729303 | **Memory store**, `memory-store.ts`: one `JSON.stringify` per record gives both the size check (the bytes of `JSON.stringify([key, value])`, computed from the value's JSON) and the stored copy; a record is parsed and deep-frozen on its first read, and that frozen copy answers every later read. Evidence records and settled operation records are never parsed. | `store-contract.ts` unchanged and passing. `state-store.test.ts` P1-2: a value changed after commit and before any read leaves the store as committed; reads and scans answer one deep-frozen copy; the record limit at exactly 16,384 bytes with escapes and multi-byte characters in the key, one byte over refused. | Gp′ N=1: CPU −29 µs/call, −13 KiB/call, p50 −0.020 ms. N=32: CPU −43 µs, −13 KiB. |
| P1-3 | 303345c | **Keyed digests once per call.** The pipeline gives each call a `CallMemo` (on `StagedCall` and `PlanQuery`), shared by the plan check, the usage read and the reservation across stages and attempts: the plan key, the usage-window, target and rolling-cap keys are computed once. The memo dies with the call: no plan handle or anything derived from it is kept across calls. Principal digests are the one cross-call cache (`plan-store.ts`): bounded at `PRINCIPAL_DIGESTS_KEPT` = 4,096, least recently used first out, keyed by the content key's check value, its key ID and the budget key. 10 digests per call → 7 (6 HMACs once the principal's is kept). | `reservation.test.ts` P1-3: through the default gate with a ring that counts its HMACs, a plan-gated call makes 6 (10 before), and again on the next calls (the plan key is computed every call). The principal cache: hits, separate entries for other key bytes or another key ID, the bound and LRU order. `CallMemo` per ring. | Gp′ N=1: CPU −7 µs, −1.7 KiB, p99 −0.04 ms (near noise). |
| P1-4 | 90f18d2 | **Decision IDs** (`refusals.ts`): `crypto.randomBytes(4096)` drawn 256 IDs at a time; each ID takes its own 16 bytes, in order, never again; a used-up draw is replaced. Same `dec_` + 128 bits base64url. | `decision-id.test.ts` (new file, so its `node:crypto` wrapper touches nothing else): 2,000 IDs well-formed and distinct; one draw of known bytes gives exactly its 256 slices in order, then a new 4,096-byte draw. | G0′ N=1: CPU −12 µs, p50 −0.014 ms, p99 −0.10 ms. Gp′ N=1: CPU −12 µs, p99 −0.11 ms. |
| P1-5 | 8e12487 | **Tool without a rule** (`stages.ts`, `gate.ts`). When no rulebook entry, no engine and no operation ID need anything (G0′'s case), the pipeline makes one copy of the arguments as sent (the always-on checks and the reserved names in the same pass), built as a parse of the canonical form would build it (plain objects, -0 as 0), and dispatches it: no canonical round trip, no hook, no reconcile. `StagedCall.argsAsSent` tells the gate's dispatch to hand that copy over instead of parsing `canonicalArgs`. Every other call of a tool without a rule makes one parse copy instead of two, then the canonical form as before. **Behaviour change:** the handler sees argument keys in the order sent. | `pipeline.test.ts` P1-5: keys in the order sent, a fresh unfrozen copy, canonical args still right, no hook called, stage-5 refusals kept; with an engine, the engine and hooks see the frozen canonical args; with an operation ID, the operation is recorded under the canonical form (keys in another order reconcile), with its evidence. `gate.test.ts`: the handler gets its own plain copy, keys as sent, -0 as 0, reserved names stripped. | G0′ N=1: CPU −11 µs, −3.7 KiB, p50 −0.009 ms. N=32: −3.7 KiB. |
| P1-6 | 1ddf819 | **Built-in rule engine** (`risk-engine.ts`, `rule-engine.ts`, `stages.ts`): `runRuleEngine` calls MCPack's own rule engine directly, no timer, race, extra turn or output check; a throw still fails closed exactly as `runEngine` fails it. Only the engine the pipeline builds takes this path; a configured `RiskEngine` keeps every guard. The rule engine now caps its own rules at 16 and freezes each hit, so its decision equals what `runEngine` made of it. | `risk-engine.test.ts` P1-6: direct and `runEngine` decisions equal over deny, hold, allow, no entry, missing measure, and a hold firing 16 `when` conditions plus the threshold (capped at 16); a throw fails closed alike (deny, or the configured hold); in the pipeline a configured engine still times out and still fails closed on malformed output and on a 65-byte rule ID. | Gp′ N=1: CPU −5 µs, −3.5 KiB. N=32: CPU −10 µs, −3.2 KiB. |
| P1-7 | 22c6338 | **Once per call, not per attempt** (`reserve.ts`): the argument hash, the operation key and the `authorized` evidence record come from the call's memo, shared by the reconcile and every reservation attempt. | `reservation.test.ts` P1-7: another writer makes the reservation conflict three times; every attempt commits the same operation key and the very same `authorized` record, and the call still makes 6 HMACs (12 before). | No change on the workload, as expected: after P1-1 it never retries in-process. It saves work only when another process wins a compare-and-set. |
| P1-8 | 8d4d5b3 | **Raw-byte scan** (`raw-scan.ts`): a plain ASCII key with no escape is checked where it lies, against the forbidden names and the object's earlier keys, byte by byte. An object keeps a `Set` of decoded keys only once it has an escaped or non-ASCII key (decoded as before, invalid UTF-8 included) or more than 16 keys, so the cost stays linear. Containers are a number stack and a flag stack instead of frame objects; each object's wait-for-a-key flag is saved and restored around an inner container, as the frames kept it, so malformed input gets the same answer. | `raw-scan.test.ts` P1-8: the previous scan, verbatim, as the oracle on 20,000 generated messages (well-formed and malformed, escapes, non-ASCII, invalid UTF-8, up to 40 keys, containers in key position), every answer covered; mutation-checked. Unit cases past 16 keys and across byte-compared and decoded keys. | G0′ N=1: CPU −4 µs, −3.1 KiB, p99 −0.08 ms. Gp′: −2 KiB. |
| P1-9 | fdf4a7c | **Timed dispatch** (`stages.ts`): one promise answered by whichever comes first, the dispatch or the one timer (none without a handler timeout); no timeout promise, no `Promise.race`, no settlement promise. A late result still settles as `late`, an error as `error`, the request's abort still reaches the tool. A dispatch that throws at once rejects the call and clears the timer. | `reservation.test.ts` P1-9: one timer of the handler timeout, cleared with the answer, the request's abort listener removed, no timer without a timeout; a dispatch that throws at once leaves the operation `reserved` past the timeout; an error after the timeout leaves it `uncertain`. Existing QU-3, QU-4 and R1-B-3 timeout and late-result tests unchanged. | Gp′ N=1: CPU −6 µs, −0.6 KiB (near noise). |

### Medians after each item

Each item on its own commit, measured after the item before it (B1′ is unchanged code: its spread is the noise).

**Gp′** (medians; p50 and p99 in ms, CPU in ms per call, KiB allocated per call)

| Step | N=1 p50 | N=1 p99 | N=1 CPU | N=1 KiB | N=32 p50 | N=32 p99 | N=32 CPU | N=32 KiB | N=32 refused |
|---|---|---|---|---|---|---|---|---|---|
| head | 0.410 | 2.149 | 0.517 | 242.7 | 58.695 | 75.630 | 1.826 | 1169.5 | 186 |
| P1-1 | 0.407 | 2.143 | 0.517 | 242.6 | 16.327 | 22.673 | 0.576 | 242.7 | 0 |
| P1-2 | 0.387 | 2.104 | 0.488 | 229.4 | 15.239 | 22.057 | 0.533 | 229.8 | 0 |
| P1-3 | 0.382 | 2.067 | 0.481 | 227.7 | 14.875 | 21.717 | 0.537 | 228.0 | 0 |
| P1-4 | 0.365 | 1.960 | 0.469 | 227.2 | 14.344 | 20.897 | 0.517 | 227.5 | 0 |
| P1-5 | 0.370 | 2.028 | 0.469 | 227.4 | 14.757 | 21.261 | 0.526 | 227.5 | 0 |
| P1-6 | 0.367 | 2.001 | 0.464 | 223.9 | 14.438 | 20.944 | 0.516 | 224.3 | 0 |
| P1-7 | 0.362 | 2.014 | 0.464 | 224.6 | 14.406 | 20.643 | 0.517 | 224.6 | 0 |
| P1-8 | 0.365 | 2.012 | 0.465 | 222.5 | 14.395 | 20.680 | 0.515 | 222.2 | 0 |
| P1-9 | 0.363 | 2.012 | 0.459 | 221.9 | 14.422 | 20.769 | 0.519 | 222.0 | 0 |

**G0′** (medians; p50 and p99 in ms, CPU in ms per call, KiB allocated per call)

| Step | N=1 p50 | N=1 p99 | N=1 CPU | N=1 KiB | N=32 p50 | N=32 p99 | N=32 CPU | N=32 KiB |
|---|---|---|---|---|---|---|---|---|
| head | 0.197 | 1.554 | 0.291 | 160.8 | 3.041 | 7.341 | 0.166 | 159.9 |
| P1-1 | 0.200 | 1.594 | 0.293 | 160.7 | 3.096 | 7.360 | 0.167 | 159.8 |
| P1-2 | 0.192 | 1.610 | 0.282 | 160.8 | 3.035 | 7.160 | 0.166 | 159.8 |
| P1-3 | 0.195 | 1.616 | 0.286 | 160.9 | 2.985 | 6.659 | 0.164 | 160.0 |
| P1-4 | 0.181 | 1.519 | 0.274 | 160.5 | 3.025 | 6.898 | 0.163 | 159.5 |
| P1-5 | 0.172 | 1.481 | 0.263 | 156.8 | 2.892 | 7.051 | 0.161 | 155.8 |
| P1-6 | 0.173 | 1.512 | 0.269 | 156.9 | 2.849 | 6.614 | 0.160 | 156.1 |
| P1-7 | 0.175 | 1.547 | 0.264 | 157.0 | 2.829 | 6.798 | 0.160 | 155.9 |
| P1-8 | 0.169 | 1.472 | 0.260 | 153.9 | 2.743 | 6.734 | 0.157 | 152.8 |
| P1-9 | 0.170 | 1.474 | 0.262 | 153.9 | 2.767 | 6.837 | 0.159 | 152.8 |

**B1′** (medians; p50 and p99 in ms, CPU in ms per call, KiB allocated per call)

| Step | N=1 p50 | N=1 p99 | N=1 CPU | N=1 KiB | N=32 p50 | N=32 p99 | N=32 CPU | N=32 KiB |
|---|---|---|---|---|---|---|---|---|
| head | 0.096 | 0.701 | 0.179 | 137.2 | 2.146 | 5.829 | 0.132 | 136.4 |
| P1-1 | 0.098 | 0.759 | 0.185 | 137.2 | 2.149 | 6.241 | 0.133 | 136.4 |
| P1-2 | 0.096 | 0.704 | 0.177 | 137.0 | 2.124 | 6.148 | 0.132 | 136.4 |
| P1-3 | 0.098 | 0.670 | 0.178 | 137.1 | 2.087 | 5.943 | 0.130 | 136.3 |
| P1-4 | 0.099 | 0.723 | 0.185 | 137.1 | 2.180 | 5.826 | 0.132 | 136.3 |
| P1-5 | 0.100 | 0.638 | 0.184 | 137.1 | 2.137 | 5.943 | 0.132 | 136.3 |
| P1-6 | 0.097 | 0.644 | 0.179 | 137.1 | 2.123 | 6.158 | 0.131 | 136.3 |
| P1-7 | 0.098 | 0.696 | 0.183 | 137.3 | 2.137 | 6.047 | 0.132 | 136.3 |
| P1-8 | 0.097 | 0.730 | 0.181 | 137.2 | 2.091 | 5.761 | 0.130 | 136.4 |
| P1-9 | 0.100 | 0.720 | 0.182 | 137.1 | 2.170 | 5.754 | 0.132 | 136.4 |

## Decisions for the CTO to check

1. **P1-1, the regression test is not a burst of exactly 32.** A one-shot burst of 32 calls can't fail before the fix: every lost compare-and-set is matched by a different caller's success, so a caller loses at most 31 times, under the 64 attempts. The workload starves callers only in its closed loop (callers that finish come straight back), and under vitest's timing it didn't happen in my tries (no refusal in 5 runs of 3,840 calls through the gate, or in runs of 3,000 through the edge and SDK client). So the test keeps the 32 and asserts what the bug costs deterministically: 32 concurrent calls by one person all run, the usage is counted 32 times and no commit conflicts (496 before). A second test sends 96 at once (`MAX_RESERVE_ATTEMPTS` + 32): before the fix, the 32 past attempt 64 got `quota.contention`; now none do. Both fail on 2eef664.
2. **P1-1, which calls take a turn.** Only calls that reserve against counters the person's other calls share: a tool that needs a plan, keeps a cumulative window for its approval threshold, or has a rolling cap for the caller's role. A harmless tool with a rulebook entry (`needsPlan: false`, nothing else) reserves only its own operation record, which can't conflict, so it doesn't wait. Otherwise a slow configured `RiskEngine` (stage 7, inside the turn) would put all of a person's harmless calls in single file. Making every tool with a rulebook entry take a turn is a one-line change if you prefer it.
3. **P1-1, hold admission runs after the turn.** A held call ends its turn when stage 7 holds it, before stage 8 writes the hold: a hold reserves nothing that the turn protects.
4. **P1-1, `quota.queue_full` is a stage-6 refusal** (where the turn is taken), with the generic refusal.
5. **P1-1, the direct-call reconcile stays outside the queue.** It runs before stage 6, as D-18-46 bounds the turn. Its claim commits against the plan's version, so under heavy concurrency the same person's reservations can still make an operation-ID retry lose its 16 attempts (`quota.contention`). Nothing sets MCPack's operation ID yet; moving the reconcile inside the turn is a small change if you want it.
6. **P1-3, the cache key adds the key ID.** The principal digest names the key ID (`hmac-sha384:<id>:<hex>`), so the cache is keyed by the check value, the key ID and the budget key; check value and budget key alone could answer a digest naming another ID for the same key bytes. The cache is module-level (one per process, shared by gates; entries never mix keys).
7. **P1-3, a per-call memo.** Digests are passed along as a `CallMemo` on `StagedCall` and `PlanQuery` (internal, optional fields), not as one field per digest, because P1-7 needs the same per-call carrier across attempts. Each value is kept with the ring it was made under; another ring starts over, so a key loaded mid-call can't mix.
8. **P1-5, canonical arguments are still made on the dispatch-only path**, as a string, with no parse: `StagedCall.canonicalArgs` stays true for every call (D-18-37's test reads it), and it costs about a microsecond. I read "no canonical round trips" as no canonicalise-then-parse. The path applies only with no rulebook, no `RiskEngine` and no operation ID: with a rulebook in enforce mode every tool has an entry, and the rule engine reads every call.
9. **P1-5, the handler's copy matches the old values exactly.** -0 becomes 0 and objects are plain (`Object.prototype`), as the canonical round trip made them; only key order changes. Arrays with holes (impossible from JSON) would now reach the handler instead of failing the round trip; no entry point accepts arguments that aren't parsed JSON.
10. **P1-6, the rule engine caps its own output.** A hold can fire 16 `when` conditions plus `hold.threshold`; `runEngine` kept the first 16, so the engine now does the same, and the direct run equals the old one.
11. **P1-8, the scan's answers are unchanged for malformed input too**, including an object that gets an inner container before its first key (`{{}"__proto__":1}` is still refused, not left to the parser), checked against the old scan as an oracle.

## Behaviour changes other tests saw

- P1-5: CT-4 (`call-tool.test.ts`) expects the handler payload with keys as sent (`JSON.stringify`) instead of canonical; the direct and `call_tool` paths still match each other. `gate.test.ts` "handler-context: a tool without a rulebook entry…" expects keys as sent (and now also checks -0, plain objects and a fresh copy). `gate.test.ts` R1-C-7 sends an operation ID so its call reaches the reservation hook, which a dispatch-only call no longer calls.
- No other existing test changed. P1-1 changed no existing expectation (QU-1's 100 concurrent calls against a quota of 10 still give 10).
- Two timing tests (`identity-http` IV-14 and `serve` IH-4) failed once in a full run while the machine was loaded and passed on every run after; they don't touch these files.

## Not done

Nothing from the item list. Not in P1, as the plan says: writing `completed` after answering, and an atomic-increment store primitive. The full 15-repetition board run is the CTO's.
