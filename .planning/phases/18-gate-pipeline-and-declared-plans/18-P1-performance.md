# Phase 18: performance plan P1 (after review round 1)

**Why.** 18-19's first full run failed the gated workload (Gp′ − B1′: N=1 +1.416 ms, N=32 +75.954 ms; ADR-002 line 1 is 1 ms and 2 ms). A profiling probe on the branch after review round 1 (ef95325) measured where the time goes. It also found a correctness bug: under the N=32 workload the gate refuses legitimate calls with `quota.contention` (about 186 per run; all 64 compare-and-set attempts lost). Bisected to R1-B-3 (addfe5a): the settle queue's extra promise turns, with a retry loop that has no fairness, starve some callers. `latency-v2.ts --gated --quick` exits 1.

**What the probe measured (ef95325, board machine, median of 3 processes).**
- N=32: each completed call makes 18.7 passes through stages 6 to 9 (all version conflicts: usage window 71%, plan 29%). The event loop is saturated, so p99 ≈ 32 × per-call CPU.
- N=1: the p99 is mostly a young-generation GC pause (1.4 to 1.6 ms). Gp′ allocates 239 KiB per call against B1′'s 136 KiB, so more than 1% of its calls overlap a pause.
- Gp′ over G0′ per call: +220 µs CPU, +78 KiB. Largest costs: memory-store copies (58 µs), reserve/settle/evidence bookkeeping (31 µs), 10 HMAC-SHA384 digests (29 µs), async plumbing (19 µs), the decision ID (10 µs).
- G0′ (ungated) rose since Phase 17 (CPU 0.261 → 0.302 ms per call, +13 KiB): the per-call `randomBytes` decision ID, the pipeline's copies and awaits on a tool without a rule, and the raw-byte scan.
- With all prototype fixes, Gp′ N=1 p99 2.12 → 1.96 ms and N=32 p99 70.8 → 20.6 ms: both verdicts still fail. The board decides what happens to the gated limit; nothing here changes the limits, the workload or the method.

## Items (one engineer, in order, one commit per item)

| ID | Item | Behaviour change |
|---|---|---|
| P1-1 | **Per-person reservation queue** (D-18-46). In one process, a person's plan-gated and quota calls take turns from the stage-6 plan check through the stage-9 reservation commit; the queue is released before dispatch, so a tool's run never holds it. Compare-and-set stays for other processes. A person with more than a fixed number of calls waiting gets the generic refusal (evidence `quota.queue_full`). Fixes the `quota.contention` refusals. | Yes, for the better (D-18-46) |
| P1-2 | Memory store: one serialisation per record; parse and freeze a stored value only on first read. The store contract (`test/support/store-contract.ts`) passes unchanged. | No |
| P1-3 | Keyed digests computed once per call and passed along (10 → 7 per call); a bounded cache of principal digests keyed by the content key's check value. No cache of plan handles across calls. | No |
| P1-4 | Decision IDs from a refilled pool of random bytes; same format and generator. | No |
| P1-5 | Tool without a rule: one parse copy, no canonical round trips and no hook awaits unless something needs them (canonical args still made when an operation ID is set). | Minor: the handler sees argument keys in the order sent |
| P1-6 | The built-in rule engine runs directly, without the timer, race and output check that guard a configured `RiskEngine`. | No |
| P1-7 | The `authorized` evidence, argument hash and operation key built once per call, not once per attempt. | No |
| P1-8 | Raw-byte scan without a `Set` per object or a decode per key. | No |
| P1-9 | Lighter timed dispatch (one timer, no extra promise). | No |

**Not in P1 (board options):** writing `completed` after answering (a retry in that window would get "in flight"); an atomic-increment store primitive (changes the store contract).

**After P1:** the full board-method run (`latency-v2.ts --gated --reps 15`), recorded in 18-LC-latency.md, then the board's decision on the gated limit.
