# Phase 20: Contracts draft (D-20-03, plan 20-01)

**Status:** DRAFT for the board's sign-off in plan 20-01. Written 2026-12-11, after the board's answers to Q1–Q10 (`20-CONTEXT.md`, "Board answers"; D-20-23). An independent review (D-20-21) comes before sign-off.
**What this is:** every contract change Phase 20 makes before ADR-004 v1 is written:
- the v1 shapes of the three adapter interfaces;
- the conformance suite's API and checks;
- the evidence changes;
- the new public helpers;
- the ingress refusal texts;
- the identity limits;
- the rest of Q4;
- the new metrics.

Plans 20-05 to 20-15 build from this text. Where code and this text disagree after sign-off, the code changes, or the question goes back to the board.
**Code baseline:** `feat/20-conformance-e2e` at `d25f2bc` (20-02 and 20-04 merged). File:line references are to that commit.
**Reads with:** `19-FORMAT-DRAFT.md` (signed 2026-12-09; §4 of this draft amends its §3), ADR-004 v0 (`../16-sdk2-identity-spike/ADR-004-interface-contracts-v0.md`), `20-RESEARCH.md` §2–§4.

---

## 1. Scope, marks and version rules

### 1.1 Stability marks (D-20-12)

The three marks of `19-FORMAT-DRAFT.md` (lines 6–12), unchanged:

| Mark | Meaning |
|---|---|
| **[PUBLIC, STABLE]** | Part of the 2.0.0 API or a format other software reads. After 2.0.0 it changes only in a major release. A minor release may add optional fields, new union members only where this draft says readers must ignore unknown ones, and new exports |
| **[DOCUMENTED]** | Operators see and rely on it (message wording, file names, rule IDs and fact names), but software shouldn't parse its wording. A minor release may change it, with a CHANGELOG note, under the rules given per item |
| **[INTERNAL]** | May change without notice |

v0's `Hold`, `Plan`, `PlanStatus` and `ApprovalGrant` become **[INTERNAL]**. They are state records, and none is exported. The public views are `HoldView`, `PlanView` (the engine's) and `DeadLetterView`.

### 1.2 Version rules

- **The 2.x rule.** From 2.0.0, a [PUBLIC, STABLE] name, field, function, option, CLI command, flag or exit code is never renamed or removed in 2.x. A minor release may add optional fields and options, new exports and new CLI commands. "Optional" means a reader written for 2.0.0 works unchanged.
- **Format versions don't follow the ADR's revision (D-20-13).**
  - `v: 0` stays on `EvidenceRecord`, `HoldStatement`, `SignedAction`, `HoldEvent` and `Checkpoint`.
  - `MCPackMetrics.v` stays `1`.
  - The approver routes stay `/v0/`.
  - A format's `v` changes only on a breaking change to that format.
- **Unknown fields.**
  - Readers of evidence records, hold events and `metrics()` must ignore fields they don't know.
  - `Checkpoint` is the exception: it is closed (§2.4).
- **ADR-004 v1's home (D-20-11, Q9).**
  - The full v1 text goes in `docs/contracts.md` ("Adapter contracts" in the nav).
  - Its history and Appendices A–C stay in this folder.
  - `src/contracts.ts` stays the source of truth for the types.
  - `test/contracts.test.ts` checks the page's code blocks against it.
  - "Published" means on `main`; the docs site follows at the 2.0.0 release.

### 1.3 Provisional sections (D-20-15)

These are marked **[PROVISIONAL]** in v1. Phase 21 may change them, and nothing else, before it freezes ADR-004:
1. **`RiskEngine.evaluateResponse`** and its context: a `ResponseContext` with a bounded projection of the result, its timeout and throw rules, the per-principal drift score and "reach" on `CallContext`, and data-class labels on tool rules.
2. **Watch-mode evidence:**
   - how a record shows "would have denied";
   - D9's watch-branch `gap` record;
   - whether watch mode charges quotas.
3. **The separate-OS-user check's report:** the writer-record field, the metric and the log line.
4. **The cross-tool-rules adapter's** name and shape.
5. **The `toolError` flag** on `completed` records (§4.2): its shape is fixed here, and Phase 21 builds it.

The conformance suite is versioned (§3.1). Phase 21 raises `suiteVersion` when it adds checks for these.

---

## 2. The adapter interfaces (v1)

The exact types as they ship. Types live in or move to `src/contracts.ts` (20-14), with re-exports from where they are today.

### 2.1 `RiskEngine` **[PUBLIC, STABLE]**, `evaluateResponse` **[PROVISIONAL]**

The types are unchanged from the code (`src/engine/risk-engine.ts:21-145`): `Outcome`, `Severity`, `RuleHit`, `Limits`, `Decision`, `PlanView`, `CallContext`, `PlanRequest`, `PlanContext` and `RiskEngine`. One change: `CallContext.principal` carries `quotaKey` (§8.1). v0 differs from the code in `Limits.measure`, `CallContext.target[]` and `usedInWindow`; v1 is the code.

**The behaviour an engine must meet:**

1. **Deterministic.**
   - The same context gives the same `outcome`, `scores`, `rulesFired` and `hold`.
   - Changing only `decisionId` or `now` changes nothing an engine relies on, unless the engine documents a time rule.
   - A run on approval re-evaluates the stored request with a new `decisionId` and a later `now`. The approval stands only if the same rule IDs and approver role fire (`src/approvals/run.ts:356-367`).
   - An engine must not read the wall clock (`Date.now`, `new Date()`) or keep state between calls that changes a decision. It may read `ctx.now`.
2. **Read-only input.** An engine must not mutate the context. Core may pass frozen objects.
3. **Time limit: 5,000 ms** (`DEFAULT_ENGINE_TIMEOUT_MS`, `risk-engine.ts:161`; not configurable in 2.0).
   - At the limit, core aborts `signal`, ignores any later answer, and records the decision as `deny` with rule `engine.timeout` (severity `critical`).
   - An engine should stop work when `signal` aborts.
4. **Throws and malformed output fail closed** (`runEngine`, `risk-engine.ts:278-310`).
   - A throw, a rejected promise, or output that isn't a well-formed `Decision` is a `deny` with rule `engine.error`.
   - Well-formed means:
     - `outcome` is one of the three;
     - `rulesFired` is an array of `{ id, severity?, detail? }` with `id` 1–64 UTF-8 bytes;
     - `scores` is an object of finite numbers keyed by 1–64-byte strings.
   - Each field is read once (getters can't change an answer after the check).
5. **`critical` never allows.** An `allow` with any `critical` hit is recorded as `deny`.
6. **Caps.**
   - Core keeps at most 16 rules (critical hits first) and the first 16 scores in key order (`risk-engine.ts:204-211`). The rest are dropped.
   - The comment on `PERSISTED_LIMITS` (`src/contracts.ts:98`) says over-cap output is an engine error. The code truncates. See open item 1.
7. **Core owns the record.** Core writes its own `decisionId`, `policyHash` and `engine { name, version }` into the decision (`sanitise`, `risk-engine.ts:189-232`), whatever the engine returns.
8. **`detail`** goes to evidence only, never to the wire.
9. **`evaluatePlan` is optional.** Without it, a plan passes the engine (`risk-engine.ts:284-286`). With it, the same rules apply.
10. **The engine runs only for a call that passed** the role check, the static hard rules and the plan checks (ADR-003 §1).

### 2.2 `EvidenceSink` **[PUBLIC, STABLE]**

The type is unchanged (`src/evidence/sink.ts:101-106`):

```ts
interface EvidenceSink {
  readonly name: string;                 // 1–128 characters; may appear in log lines
  write(batch: readonly EvidenceRecord[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }>;
  readonly checkpoints?: CheckpointStore;
  close(): Promise<void>;
}
```

**What the drain sends** (`src/evidence/drain.ts:20-48`, `:398-460`):
- **Batch shape.** Batches of at most 1 MiB of records, in `evidenceSeq` order, contiguous after the last acknowledged record, one `write` at a time. A batch may start below what the sink holds (a replay).
- **Timing.**
  - Each `write` gets `evidence.sinkTimeoutMs` (default 10,000 ms; 100–600,000). Past it, core aborts `signal`.
  - The drain writes at most once a second, unless 512 KiB or more is waiting.
- **Retries.** A `write` that throws, rejects, times out or acknowledges nothing new is a failure. Core sends the same records again with backoff (100 ms doubling to 5 s).

**The behaviour a sink must meet:**
1. **`ackedThroughSeq` is an `evidenceSeq`:** the highest one the sink holds durably after this batch. Durably means it survives the sink's own crash or restart. Acknowledging before then is non-conforming. The suite can't detect it (§3.6).
2. **Never above what it holds** (I5). Core ignores an answer that moves back, and treats an answer above the batch's last record as that record (`drain.ts:432`).
3. **Idempotent by `evidenceSeq`** (I1–I4). A record at or below what the sink holds is skipped, so a replay leaves each record once, also across a new instance over the same storage.
4. **Stores records exactly as given**, in `evidenceSeq` order.
   - A sink must not reject or rewrite a record because of a field it doesn't know. Phase 21 adds optional fields (§4.2).
   - `verifyEvidenceChain` must pass over what the sink returns (O1).
   - `ts` may go down between records (a clock reset, O2). Order follows `evidenceSeq`, never `ts`.
5. **Fails closed.**
   - An aborted `signal` must make `write` reject, or resolve without acknowledging anything it didn't store (S1).
   - A `write` cut off partway, then replayed, leaves each record once and no torn record (S2).
   - While its storage is down, `write` rejects and never acknowledges (S3).
6. **`close()`** releases resources. After it, the drain calls nothing.
7. **`checkpoints`** is present only when the sink keeps checkpoints (§2.3).

The reference sink is `fileEvidenceSink` (`src/evidence/file-sink.ts`). MCPack's own file sink, configured as `config.evidence.sink`, is used as it is, not through an adapter (20-02).

### 2.3 `CheckpointStore` **[PUBLIC, STABLE]**

The type is unchanged (`src/evidence/sink.ts:67-78`):

```ts
interface CheckpointStore {
  readonly location: 'local' | 'remote';
  append(cp: Checkpoint, signal: AbortSignal): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: 'conflict' }>;
  latest(signal: AbortSignal): Promise<Checkpoint | null>;
}
```

**The behaviour a store must meet:**

1. **One chain per deployment.** A store instance is configured for one deployment. `latest` and `append` concern that deployment's chain only.
2. **Compare-and-append** (`appendVerdict`, `src/evidence/checkpoint.ts:217-221`), which applies only to a well-formed checkpoint for this deployment (rule 5):

   | Case | Answer |
   |---|---|
   | The store holds nothing and `cp.prev` is null | Append, `{ ok: true }` |
   | `cp` is canonically equal (RFC 8785) to the latest | `{ ok: true }` again (an idempotent acknowledgement) |
   | `cp.prev` is the latest's digest, `cp.seq` is greater and `cp.evidenceSeq` is no smaller | Append, `{ ok: true }` |
   | Anything else | `{ ok: false, reason: 'conflict' }`, with the history unchanged. This includes a fork (`cp` extends an older checkpoint) |

   `ts` is not part of the rule: a lower `ts` that extends the latest is accepted (C4). Resolving `ok: true` is the acknowledgement: the checkpoint is then durable.
3. **`latest`** returns the last acknowledged checkpoint, canonically equal to what was appended (R1), also from a fresh instance (R2). It returns null only when the deployment's chain is empty.
   - A store that can't read its data must reject, never answer null (X1). Null means "empty", and startup would then refuse unless the operator confirms a fresh store (`enableCheckpointsAtSeq`).
4. **Failures reject.**
   - A failed append rejects and never answers `ok` (X2).
   - An already-aborted `signal` makes either call reject, with the history unchanged (X3).
   - A torn append is never returned by `latest` (X4).
   - Wrong credentials make calls reject, not answer null (R4).
5. **Refusals of bad input** (Q2; D-20-23 (2)).
   - `append` rejects, and never answers `ok` or `conflict`, when `cp` fails `checkpointProblem` (`checkpoint.ts:234-252`: exactly the fields, `v: 0`, digests, `evidenceSeq ≤ seq`, a `sha384` policy hash).
   - It rejects the same way when `cp.deployment` isn't this store's deployment (V1, V2).
   - The rejection is an `Error` whose message names the problem, never the checkpoint's contents.
   - `conflict` keeps one meaning: your view of the latest checkpoint is stale.
6. **Appenders and isolation, by `location`** (Q2):
   - **`'local'`: one appender.**
     - Only one process appends at a time. In MCPack that is the copy holding the drain duty and its lock.
     - Concurrent appends on one instance must still give exactly one `ok` (C5).
     - Two instances over one storage are not required to serialise (C6 is skipped).
     - A local store holds one deployment. The first checkpoint fixes it, and a checkpoint for another deployment is rejected (rule 5; R3-local).
     - A local store is never the off-machine tamper alarm (ADR-001 §4.8).
   - **`'remote'`: several appenders.**
     - Two instances appending concurrently to the same chain must give exactly one `ok` (C6).
     - Stores opened for two deployments on one storage never see each other's checkpoints (R3-remote).
     - Only a remote store counts as the off-machine tamper alarm (ADR-001 §4.8). The alarm detects a rolled-back journal at startup; enforce mode never waits on the store to decide a call.

**The reference store** is `fileEvidenceSink({ dir }).checkpoints` (`file-sink.ts:265-358`), `location: 'local'`. 20-09 adds rule 5's checks to its `append`. Today it runs only `appendVerdict` (`file-sink.ts:319`).

### 2.4 `Checkpoint` **[PUBLIC, STABLE]**, closed

The type is unchanged (`src/evidence/sink.ts:41-56`): `v: 0`, `deployment`, `seq`, `head`, `evidenceSeq`, `evidenceHead`, `policyHash`, `setting`, `ts`, `prev`.

**Forward compatibility (carry 11):**
- `Checkpoint` is closed. It has exactly these fields, and 2.x adds none.
- A checkpoint's digest (`prev` of the next one) covers its canonical JSON. A new field would make old and new gates disagree on every digest.
- A change to the shape is `v: 1`. A gate that reads a `v` it doesn't know from `latest()` refuses startup, naming the version: it fails closed.
- Startup already refuses anything that fails `checkpointProblem` (`readLatestCheckpoint`, `checkpoint.ts:456-473`).
- A store must return exactly what it acknowledged. It must not add fields or metadata.

---

## 3. The conformance suite: `@llvs/mcpack/conformance` **[PUBLIC, STABLE]**

### 3.1 Shipping

- **Packaging.** A subpath export of the core package (Q1):

  ```json
  "./conformance": { "types": "./dist/conformance/index.d.ts", "import": "./dist/conformance/index.js" }
  ```

  It needs no runtime dependency and no test runner, on Node 22.13 or later, ESM only.
- **How it judges.** It judges adapters with core's own code (D-20-05): `runEngine`, the drain and buffer, the record chain, `appendVerdict` and `checkpointProblem`. They are embedded and not exported.
- **Generated inputs.** Seeded generators, no `fast-check`.
- **Timing.**
  - Every duration is timed with `performance.now()`.
  - Checks run one after another, because D4 patches `Date.now`.
  - The drain's timings are injectable, so a full run of the three reports takes seconds.
- **Versions.** `SUITE_VERSION = 1`, `CONTRACTS = 'adr004-v1'` (D-20-07). Phase 21 raises the suite version when it adds response-hook and watch-mode checks.

### 3.2 Exports

```ts
export const SUITE_VERSION: 1;
export const CONTRACTS: 'adr004-v1';

export type ConformanceProperty =
  | 'determinism' | 'fail_closed' | 'record_ordering' | 'idempotent_ack'
  | 'buffer_draining' | 'compare_and_append' | 'read_back' | 'isolation' | 'validation';

export interface CheckResult {
  readonly id: string;                         // §3.4, e.g. 'D1', 'C5'
  readonly property: ConformanceProperty;
  readonly level: 'required' | 'advisory';
  readonly status: 'pass' | 'fail' | 'skip';
  /** Why it failed or was skipped: fixed text plus counts and IDs, never a record's or context's contents. */
  readonly message?: string;
  readonly ms: number;                         // three decimals
  /** Advisory figures, e.g. { p99Ms, recordsPerSecond, drain256MiBSeconds }. */
  readonly measurements?: Readonly<Record<string, number>>;
}

export interface ConformanceReport {
  readonly suiteVersion: 1;
  readonly contracts: 'adr004-v1';
  readonly kind: 'risk_engine' | 'evidence_sink' | 'checkpoint_store';
  readonly subject: string;                    // the engine's "name@version", the sink's name, or "<location> checkpoint store"; options.label overrides
  /** No required check failed. */
  readonly ok: boolean;
  /** Required checks skipped because their hook wasn't given (§3.3): ok, but not fully checked. */
  readonly notChecked: readonly string[];
  readonly results: readonly CheckResult[];
}

export function checkRiskEngine(engine: RiskEngine, options?: RiskEngineCheckOptions): Promise<ConformanceReport>;
export function checkEvidenceSink(open: SinkOpener, options?: EvidenceSinkCheckOptions): Promise<ConformanceReport>;
export function checkCheckpointStore(open: StoreOpener, options?: CheckpointStoreCheckOptions): Promise<ConformanceReport>;

/** A valid, frozen CallContext with defaults for every field not given (a static principal, role 'agent', a tool 'sample_tool'). */
export function callContext(partial?: Partial<CallContext>): CallContext;
/** The same for PlanContext. */
export function planContext(partial?: Partial<PlanContext>): PlanContext;
/** `count` valid, chained evidence records (both chains, real hashes), seeded; for a sink's own tests. */
export function sampleEvidenceRecords(count: number, options?: SampleRecordOptions): { readonly records: readonly EvidenceRecord[]; readonly setting: HashSetting };
/** Plain text, one line per check, failures first; for a CI log. */
export function formatReport(report: ConformanceReport): string;
```

`ok` and `notChecked` together: MCPack's own tests require `ok && notChecked.length === 0` of every reference adapter.

### 3.3 Options

```ts
interface RiskEngineCheckOptions {
  readonly contexts?: readonly CallContext[];     // default: 200 generated contexts (seeded)
  readonly plans?: readonly PlanContext[];        // default: 50 generated, when the engine has evaluatePlan
  readonly mustNotAllow?: readonly CallContext[]; // F3; without it F3 is skipped and listed in notChecked
  readonly repeats?: number;                      // D1; default 5, 2–100
  readonly seed?: number;                         // default 1
  readonly stubWallClock?: boolean;               // D4; default true; false skips D4
  readonly label?: string;
}

/** A place is storage the suite names; the same `storage` must reach the same data, through a new instance each call. */
interface SinkPlace { readonly storage: string }  // [a-z0-9-]{1,32}, unique per check
type SinkOpener = (place: SinkPlace) => EvidenceSink | Promise<EvidenceSink>;

interface EvidenceSinkCheckOptions {
  /** What the storage holds, in its order. Needed by I4, I5, O1, O2, S2, S3 and B1; without it they are skipped and listed in notChecked. */
  readonly readBack?: (place: SinkPlace) => Promise<readonly unknown[]>;
  /** Make the storage fail and recover. Needed by S3; optional for B1, which then also runs with the first two writes failing. */
  readonly fault?: (place: SinkPlace) => { down(): void | Promise<void>; up(): void | Promise<void> };
  readonly backlogBytes?: number;                 // B1; default 3 MiB (above two batches), at most 512 MiB
  readonly sinkTimeoutMs?: number;                // B2; default 10,000, as core's
  /** The drain's timings for the suite's run; defaults are fast (delay 0, poll 10 ms, no pacing, backoff 1–20 ms). */
  readonly drainTimings?: { readonly delayMs?: number; readonly pollMs?: number; readonly sendIntervalMs?: number; readonly backoffMs?: { readonly min: number; readonly max: number } };
  readonly seed?: number;
  readonly label?: string;
}

interface StorePlace { readonly storage: string; readonly deployment: string } // deployment: [A-Za-z0-9._-]{1,64}
type StoreOpener = (place: StorePlace) => CheckpointStore | Promise<CheckpointStore>;

interface CheckpointStoreCheckOptions {
  /** Needed by X1, X2 and X4; without it they are skipped and listed in notChecked. */
  readonly fault?: (place: StorePlace) => { down(): void | Promise<void>; up(): void | Promise<void>; tearNextAppend?(): void | Promise<void> };
  /** A store for `place` opened with wrong credentials. Needed by R4 (remote stores only; skipped for local). */
  readonly wrongCredentials?: (place: StorePlace) => CheckpointStore | Promise<CheckpointStore>;
  readonly seed?: number;
  readonly label?: string;
}

interface SampleRecordOptions {
  readonly seed?: number;
  readonly setting?: HashSetting;                 // default { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' }
  /** Make ts go back by this many ms at the middle record (a clock reset), as O2 uses. */
  readonly clockStepBackMs?: number;
}
```

- **Missing hooks.** A required check whose hook wasn't given is `skip`, and its ID is listed in `notChecked`. It doesn't fail `ok`. Advisory checks never affect `ok`.
- **The suite never throws for an adapter's fault.** It throws only for invalid options (`MCPack: …`).

### 3.4 The checks

Level "required" unless marked advisory (D-20-04). Each check runs on fresh storage.

**Risk engine** (each call goes through the embedded `runEngine`):

| ID | Property | Asserts |
|---|---|---|
| D1 | determinism | `repeats` evaluations of each frozen context, and of a `structuredClone` of it, give deep-equal `{ outcome, scores, rulesFired, hold }` |
| D2 | determinism | Changing only `decisionId` changes none of them |
| D3 | determinism | The corpus evaluated shuffled and 8 at a time gives the same result per context as D1 (no hidden state) |
| D4 *(advisory)* | determinism | With `Date.now` moved +1 h, then −3 s, the results are the same. Skipped with `stubWallClock: false` |
| F1 | fail_closed | Every output passes core's check unchanged: no `engine.error`, no `engine.timeout`, no `allow` carrying a `critical` hit |
| F2 | fail_closed | Every call settles within 5,000 ms. Measurements: p50 and p99 ms |
| F3 | fail_closed | No `mustNotAllow` context is allowed |
| F4 *(advisory)* | fail_closed | Called with an already-aborted signal, the engine settles within 100 ms and doesn't allow |
| PD1–PD3, PF1–PF2 | as D1–D3, F1–F2 | The same over `plans`, through `evaluatePlan`. Skipped (not `notChecked`) when the engine has none |

**Evidence sink** (`sampleEvidenceRecords` gives the records):

| ID | Property | Asserts |
|---|---|---|
| I1 | idempotent_ack | The same batch twice: both acknowledge its last `evidenceSeq` |
| I2 | idempotent_ack | A batch overlapping what is held acknowledges its last record |
| I3 | idempotent_ack | A stale batch, all below what is held, acknowledges the highest held, never lower |
| I4 | idempotent_ack | A new instance over the same storage, given a replay, answers as I1–I3, and `readBack` holds each `evidenceSeq` once |
| I5 | idempotent_ack | No acknowledgement is above the highest record `readBack` shows |
| O1 | record_ordering | `readBack` is contiguous from 1, ascending, and passes `verifyEvidenceChain` |
| O2 | record_ordering | With a clock reset in the records (`ts` going down), order still follows `evidenceSeq` and O1 holds |
| S1 | fail_closed | With an already-aborted signal, `write` rejects or acknowledges nothing it didn't store |
| S2 | fail_closed | A `write` aborted partway, then replayed, leaves each record once with nothing torn |
| S3 | fail_closed | With `fault.down()`, `write` rejects and never acknowledges. After `up()` and a replay, `readBack` is exactly 1..n |
| B1 | buffer_draining | Core's real drain and buffer over an in-memory journal stand-in with a `backlogBytes` backlog (the first two writes failing when `fault` is given): the buffer reaches 0 bytes; the acknowledgement reaches the head; every batch is ≤ 1 MiB and contiguous; `readBack` is exactly 1..head |
| B2 | buffer_draining | Each 1 MiB batch is acknowledged within `sinkTimeoutMs`. A slower sink never drains, and D9 would refuse gated calls. Measurements: records per second, and seconds to drain the 256 MiB default buffer |

**Checkpoint store** (sample checkpoints are built with core's digest):

| ID | Property | Asserts |
|---|---|---|
| C1 | compare_and_append | The case table of §2.3 rule 2 (CK-4's cases, `test/checkpoints.test.ts:1168-1201`) |
| C2 | compare_and_append | `latest` is unchanged after every conflict |
| C3 | compare_and_append | A fork (extends an older checkpoint) conflicts |
| C4 | compare_and_append | A lower `ts` that extends the latest is accepted |
| C5 | compare_and_append | Two concurrent appends on one instance, both extending the latest: exactly one `ok` |
| C6 | compare_and_append | The same on two instances over one storage. Required of `'remote'`; skipped for `'local'` (single appender, not `notChecked`) |
| R1 | read_back | `latest` is canonically equal to the last appended and passes `checkpointProblem` |
| R2 | read_back | A fresh instance returns the same |
| R3 | isolation | `'remote'`: deployments A and B on one storage each see only their own chain. `'local'`: an append for B on A's storage rejects, and `latest` stays A's |
| R4 | read_back | Wrong credentials make both calls reject, never null. Remote only |
| X1 | fail_closed | With `fault.down()`, `latest` rejects, never null |
| X2 | fail_closed | With `fault.down()`, `append` rejects, never `ok`; after `up()`, history is unchanged |
| X3 | fail_closed | An already-aborted signal makes both calls reject, with history unchanged |
| X4 | fail_closed | After `fault.tearNextAppend()`, the torn checkpoint is never returned |
| V1 | validation | A checkpoint failing `checkpointProblem` (missing field, extra field, `v: 1`, bad digest, `evidenceSeq > seq`) is rejected: never `ok`, never `conflict`; history unchanged |
| V2 | validation | A well-formed checkpoint naming another deployment never extends this chain (for `'local'`, it rejects; for `'remote'`, it goes to that deployment's chain or rejects) |

### 3.5 Running it without Vitest

```js
// check-sink.mjs — node check-sink.mjs
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileEvidenceSink, readFileSinkRecords } from '@llvs/mcpack';
import { checkEvidenceSink, formatReport } from '@llvs/mcpack/conformance';

const root = await mkdtemp(join(tmpdir(), 'sink-'));
const report = await checkEvidenceSink(({ storage }) => fileEvidenceSink({ dir: join(root, storage) }), {
  readBack: ({ storage }) => readFileSinkRecords(join(root, storage)),
});
console.log(formatReport(report));
process.exitCode = report.ok ? 0 : 1;
```

MCPack's own `test/conformance.test.ts` runs the three references. The reference file sink's fault hooks go through its internal I/O seam. The same file also runs a plain `node` script like the one above, to prove the suite needs no test runner.

### 3.6 What the suite can't prove (stated in v1)

- **Ordering and "held once"** are only as strong as the author's `readBack`.
- **Without fault hooks,** fail-closed coverage is limited to aborted signals (listed in `notChecked`).
- **Durability.** It checks read-back after a reopen, not durability across a power loss. It can't prove an adapter syncs before acknowledging.
- **Engine determinism** is checked on the corpus given, not proven.

---

## 4. Evidence changes (Q5) — amends `19-FORMAT-DRAFT.md` §3

### 4.1 5a: the order of a run on approval **[PUBLIC, STABLE]** (built in 20-08)

- **Today.** The batch puts `authorized` first and the approval's own record after it (`src/pipeline/reserve.ts:1058`: `[authorized, ...run.parts.evidence]`; 19-17 O-3).
- **From 20-08:** `[...run.parts.evidence, authorized]`.
  - The `approval` record comes before the `authorized` record of the run it starts, in the same batch.
  - A dead letter's re-dispatch shares the path (`src/approvals/dead-letter.ts:816-820`): its `dead_letter` record (`dead_letter.redispatched`) comes before the new run's `authorized`.
- No field changes, and no `v` change.

### 4.2 5b: the `toolError` flag **[PROVISIONAL]**, built in Phase 21

```ts
// CallerEvidenceRecord gains:
readonly toolError?: true;
```

- **Where it appears.** Only on `completed` records, and only when the tool's result had `isError: true`. That includes a run on approval with `sideEffects: 'none'` that failed (rule `hold.failed`).
- **Never `false`.** Absent means the tool didn't report an error, or the record predates Phase 21.
- **Not on `uncertain` records.** The rule `hold.tool_error` already says it there.
- **Phase 21** adds it together with the response hook's fields, so `completed` changes once.
- **Readers** must ignore it until they use it (§1.2).

### 4.3 5c: a late tool error, and one `hold.uncertain` event per execution **[PUBLIC, STABLE]** (built in 20-08)

**Today:**
- **A tool error is dropped when the execution is already `uncertain`.** A run whose copy the sweep declared dead (`copy_died`) may then answer with a tool error. That answer (outcome `uncertain`, `late: false`) is dropped (`src/holds/hold-store.ts:855-858`).
- **A late tool error is settled again.** A tool error arriving after the run's own `handler_timeout` (`late: true`) passes that check. It settles the execution again, resets the dead letter's retention, and raises a second `hold.uncertain` event (`hold-store.ts:859-908`; D-20-23 (1)).

**From 20-08**, when an execution is already `uncertain` and a tool-error result arrives (`late` or not):
- **One evidence-only record.** No state change: the execution, the hold, its status and its dead-letter retention stay as they are. No hold event.

  ```ts
  { phase: 'uncertain',
    decisionId: '<the execution's decisionId>.late.uncertain',  // also when late is false: never the first record's '<id>.uncertain' or its evidence key
    outcome: 'allow',
    rulesFired: ['hold.uncertain', 'hold.tool_error', 'hold.after_uncertain', /* 'hold.earlier_execution' when not the latest */],
    holdId, planId, facts /* the hold's, by profile */, principalKey, role, tool, argHash, policyHash }
  ```

- **New rule ID:** `hold.after_uncertain` [DOCUMENTED].
- **A timeout or lost reply** after `uncertain` stays dropped (I-2). It adds no information.
- **The rule, [PUBLIC, STABLE]:** at most one `hold.uncertain` event per execution. A later success (`completed`) still settles a dead letter, as today.

### 4.4 The amendment to 19-FORMAT-DRAFT §3, written out

Added after §3.4 as **§3.5 Order and late results [PUBLIC, STABLE]**:

> Records are in `evidenceSeq` order, which is the order the gate decided things. `ts` can go down between records (a clock reset); readers order by `evidenceSeq`.
> - A direct call: `authorized`, then `completed` or `uncertain`; or `denied`; or `held`, then a `denied` record (`hold.check_back`) for each early check-back.
> - A run on approval: the `approval` record, then the run's `authorized` record (in the same batch), then `completed` or `uncertain`.
> - A dead letter's re-dispatch: the `dead_letter` record (`dead_letter.redispatched`), then `authorized`, then `completed` or `uncertain`.
> - A tool error for an execution already `uncertain` adds one `uncertain` record with `hold.after_uncertain` and nothing else; each execution raises at most one `hold.uncertain` event.
> - Readers ignore fields they don't know: Phase 21 adds optional fields (first `toolError?: true` on `completed`).

§3.2's comment on `principalKey` reads "HMAC of the caller's quota key" (§8.1). The value hashed is the same, so no digest changes.

---

## 5. The public helpers (Q3)

### 5.1 A: `handle.destroy()` returns a promise **[PUBLIC, STABLE]** (20-11)

```ts
interface MCPackHandle {
  destroy(options?: { readonly drainMs?: number }): Promise<void>;   // was destroy(): void (src/types.ts:574)
}
```

**Each call:**
- **Idempotent.** Every call returns the first call's promise. Later options are ignored.
- **Never rejects.** A failure in any step is logged as an operator line and the next step runs.

**The order.** Today hold events, the gate and the engine stop, then the journal and the backend close without waiting (`src/serve.ts:845-855`), and `closeJournal` (`:1365`) stops the duties before the drain. From 20-11:
1. Stop taking work, as today: hold-event delivery stops for good, the gate's timers stop, and the engine stops. New gated calls get the generic refusal.
2. **The final drain**, only in the copy holding the drain duty. It sends until the sink has acknowledged the journal's head or `drainMs` passes, whichever comes first.
   - Default `drainMs`: 5,000 (open item 2); range 0–600,000.
   - 0 skips the final drain (today's behaviour).
   - A sink that doesn't answer delays shutdown by at most `drainMs` plus one `sinkTimeoutMs` abort.
3. Stop the drain. A clean shutdown appends its checkpoint, as today.
4. Stop the duties and release their locks, so another copy takes them over (D-20-23 (3): this used to come before step 2).
5. Close the sink, flush and close the journal, and release its locks.
6. Close the backend (the wrapped server or the upstream).
7. Resolve.

**Callers that ignore the promise** behave as before, except that steps 2–6 now run in order rather than all at once. A process that exits right after `destroy()` loses the final drain, as it loses the journal's close today.

### 5.2 B: tool pins **[PUBLIC, STABLE]** (20-12)

**CLI:**

```
mcpack manifest pins --upstream <id> [--env NAME]... [--timeout-ms N] [--json] -- <command> [args...]
mcpack manifest pins --tools <file> --upstream <local|wrap|id> [--json]
```

- **The first form** starts `<command>` as proxy mode starts an upstream (`PATH` plus each `--env` variable, D-18-30). It lists its tools through every page of `tools/list`, prints the manifest's `tools` array, and stops the command.
- **The second form** reads a JSON array of `{ name, description?, inputSchema? }`. It covers build mode (`local`) and wrap mode (`wrap`).
- **Output.**
  - Plain: a JSON array sorted by name, one entry per line, ready to paste into `tools`.
  - `--json`: `{ "upstream": "<id>", "tools": [...] }`.
- **Exit codes,** as §9's:

  | Code | Meaning |
  |---|---|
  | 0 | Printed |
  | 2 | Usage error |
  | 3 | A tool can't be pinned: a schema that isn't JSON, or a duplicate name |
  | 4 | The command couldn't start, or didn't answer within `--timeout-ms` (default 30,000) |

**Code helper** (main entry):

```ts
export interface ManifestToolEntry { readonly name: string; readonly upstream: string; readonly inputSchema: Digest; readonly description: Digest }
export function manifestToolPins(
  tools: readonly { readonly name: string; readonly description?: string; readonly inputSchema?: unknown }[],
  upstream: string,
): readonly ManifestToolEntry[];   // sorted by name; throws MCPack: … on a schema that isn't JSON or a duplicate name
```

It is the same computation as `manifestToolEntry` (`src/manifest/manifest.ts:523-536`), with the schema as the server declares it, before MCPack adds `plan_handle`.

### 5.3 C: `mcpack keys init` **[PUBLIC, STABLE]** (20-12)

```
mcpack keys init <file> [--json]
```

- **Writes** a key file with the five purposes (`request`, `requestState`, `content`, `webhook`, `principal`).
  - Each purpose holds `{ "active": { "id": "<r1|s1|c1|w1|p1>", "key": "<32 random bytes, base64url>" }, "retired": [] }`.
  - The file is the shape `fileKeyProvider` reads (19-FORMAT-DRAFT §4).
- **Creates the file safely.**
  - Exclusive create (`O_CREAT | O_EXCL`), mode 0600; it never overwrites.
  - The parent directory must exist.
  - It syncs the file and the directory.
- **Prints key IDs only, never a key:**
  - plain: `wrote <file> (mode 600): request r1, requestState s1, content c1, webhook w1, principal p1`;
  - `--json`: `{ "file": "<file>", "keyIds": { "request": "r1", … } }`.
- **Exit codes:**

  | Code | Meaning |
  |---|---|
  | 0 | Written |
  | 1 | Refused: the file exists |
  | 2 | Usage error, or Windows (POSIX only, like `fileKeyProvider`) |
  | 4 | I/O or permission error |

### 5.4 E: `readFileSinkRecords` **[PUBLIC, STABLE]** (20-12)

```ts
export function readFileSinkRecords(dir: string, options?: { readonly afterEvidenceSeq?: number }): Promise<readonly EvidenceRecord[]>;
```

- **Reads** every `evidence-<16 digits>.jsonl` in `dir`, in name order, one record per line, as written.
- **Torn tails.** It drops only a torn last line: the newest file's final line, when it has no `\n`.
- **Rejects** any other line that isn't a JSON object, naming the file and line number, never its contents.
- **Filtering.** `afterEvidenceSeq` drops records at or below it.
- **Memory.** It reads the whole directory into memory; that is documented.
- **The result** is an array, so it goes straight into `verifyEvidenceChain` (which takes a synchronous `Iterable`).
- **It doesn't validate shapes.** `verifyEvidenceChain` does.

### 5.5 G: `createApproverClient({ journal })` **[PUBLIC, STABLE]** (20-11)

```ts
interface ApproverClientOptions {
  readonly socketPath?: string;
  readonly url?: string | URL;
  /** NEW: the deployment's journal.dir (absolute); the client finds the approver socket as `mcpack-approve --journal` does. */
  readonly journal?: string;
  readonly token: string | (() => string | Promise<string>);
  readonly timeoutMs?: number;
}
```

- **Exactly one** of `socketPath`, `url` and `journal`. POSIX only.
- **Construction stays synchronous** (D-20-23 (7)).
- **Finding the socket.** Before each request, until it is found, the client resolves the socket by the 19-FORMAT-DRAFT §6.4 rule (`journalSocketFor`, `src/approver/cli.ts:445`):
  - `<journal>/approver/approver.sock` when that path is at most 103 bytes;
  - otherwise the socket the listener duty's record names.

  Once found, the client keeps it. All copies of a deployment use the same path.
- **Not found yet** (no listener has run, and the path is over 103 bytes): the request fails with `ApproverClientError` code `network` and a fixed message. Nothing is sent.
- **Before each request,** the socket is checked as today (this user's socket, not a symlink, in a mode-700 directory of this user).

### 5.6 H: `listener.whenActive(signal?)` **[PUBLIC, STABLE]** (20-11)

```ts
interface MCPackApproverListener {
  /** Resolves once this copy listens (active). Rejects when the listener is closed first, or when `signal` aborts. */
  whenActive(signal?: AbortSignal): Promise<void>;
}
```

- **Without a journal:** resolves at once until `close()`.
- **With a journal:** resolves when this copy takes the listener duty. That may be never, while another copy holds it.
- **Rejections.**
  - `close()` rejects pending and later calls with `Error('MCPack: the approver listener closed before this copy listened.')`.
  - An aborted `signal` rejects with the signal's reason.

---

## 6. Ingress refusal texts (D-20-17; carry 25) **[PUBLIC, STABLE]** (20-06)

### 6.1 The texts

One fixed text per refusal class. Codes and HTTP statuses are unchanged (`src/transport/ingress.ts:45-84`, `http-edge.ts:184-215`). The texts are fixed; the only variable parts are the echoed `id` and, where marked, a fresh decision ID as the suffix ` (decision dec_…)`. That is the tool refusals' format (`src/pipeline/refusals.ts:71`).

| Class (today's text) | Code, HTTP | New `message` | `id` echoed | Decision ID |
|---|---|---|---|---|
| Raw scan `duplicate_key` ("Invalid Request") | −32600, 400 | `Invalid Request: an object in the message repeats a member name.` | §6.2 | Yes |
| Raw scan `forbidden_key` | −32600, 400 | `Invalid Request: the message uses a member name that is not allowed (__proto__, constructor or prototype).` | §6.2 | Yes |
| Raw scan `too_deep` | −32600, 400 | `Invalid Request: the message is nested too deeply.` | §6.2 | Yes |
| Raw scan `lone_surrogate` | −32600, 400 | `Invalid Request: a string in the message has an unpaired UTF-16 surrogate escape.` | §6.2 | Yes |
| The deployment's scan hook (`'hook'`) | −32600, 400 | `Invalid Request: the server's message check refused this message.` | §6.2 | Yes |
| Valid JSON, not JSON-RPC ("Invalid Request") | −32600, 400 | `Invalid Request: the message is not a JSON-RPC 2.0 message.` | §6.2 | No |
| Not UTF-8 or not JSON ("Parse error") | −32700, 400 | `Parse error: the message is not valid JSON in UTF-8.` | Never (`null`) | No |
| Over the byte limit ("Message too large") | −32600, 413 | `Message too large: the message is over this server's size limit.` | Never | No |
| A JSON array ("Batch requests are not supported") | −32600, 400 | `Batch requests are not supported: send one JSON-RPC message at a time.` | Never | No |
| Refused `Host` or `Origin` ("Forbidden") | −32600, 403 | `Forbidden: this request's Host or Origin is not allowed.` | Never | No |

**Rules:**
- **No numbers.** No text names a limit, the nesting depth, the byte limit, the hook's reason, or any byte of the input. The only exceptions are the echoed `id` and the three reserved names, which are fixed text.
- **The decision ID** is the one the gate's `scanRefused` record carries (`src/gate.ts:1314-1318`: rule `raw_scan.<reason>`). The gate returns it to the transport.
  - With evidence on and a usable principal, a `denied` record with that decision ID is written before the answer, as today.
  - Without evidence the decision ID is still fresh and still sent. That matches tool refusals.
- **No `error.data` member.**

### 6.2 The `id` echo

The `id` is taken from the raw bytes by a top-level-only extractor, never by parsing the refused message:
- **Single pass.** One linear, string-aware pass that skips nested values with a depth counter, without recursing. It is bounded by the message size, which is already within the byte limit.
- **Which member.** Exactly one top-level member whose raw key bytes are `"id"`, with no escapes.
- **Allowed values.** A JSON number matching `-?(0|[1-9][0-9]{0,14})` (a safe integer), or a JSON string of 1–128 bytes of printable ASCII (0x20–0x7E) with no `"` or `\`.
- **Output.** The value is re-serialised from what was read. Anything else, including a duplicated `id`, gives `"id": null`.

This is stricter than D-20-17's draft rule (which allowed any non-control characters): printable ASCII only. See open item 3. Nothing else from the input is ever echoed.

---

## 7. Identity limits (Q4g) **[PUBLIC, STABLE]** (20-07)

```ts
// PERSISTED_LIMITS (src/contracts.ts:102) gains:
principalScopes: 128,          // scopes per principal
scopeBytes: 256,               // UTF-8 bytes per scope
principalScopesBytes: 4096,    // UTF-8 bytes of all scopes together (the sum of each scope's bytes)
```

**Where it applies,** to every principal, whatever made it:
- **A verified token,** after the lone-surrogate check (`src/identity/principal.ts:84`).
- **A custom `identity.resolver`'s principal,** beside `carriesLoneSurrogate` (`src/identity/resolver.ts:106-108`).
- **A principal handed to `createGate` directly.** The gate's own `isUsablePrincipal` check also checks lone surrogates, cached per principal object (carry 14).
- **The static principal** has no scopes (`src/identity/static.ts:27`), so nothing changes there.

**Refusal:**
- **Never truncated.** A principal over a limit is refused, never cut down.
- **On the wire.** Over HTTP the caller gets today's 401 `invalid_token` with the one fixed text (`resolver.ts:151`, "The access token is invalid."). Nothing on the wire names the limit.
- **Operator line [DOCUMENTED]**, at most once per process per issuer, or once for the resolver:

  ```
  MCPack: a token from issuer "<issuer>" was refused: its scopes are over MCPack's limits (at most 128 scopes of at most 256 bytes each, 4,096 bytes in total). Check the scopes this issuer puts in access tokens for this audience.
  MCPack: the identity resolver returned a principal whose scopes are over MCPack's limits (at most 128 scopes of at most 256 bytes each, 4,096 bytes in total); it was refused.
  ```

  The issuer is one of the configured trusted issuers, not caller text, and it is display-escaped.

**Why 4,096 in total:** a held call stores the caller's principal in its sealed request, which is capped at 8 KiB (`heldRequestBytes`). The earlier proposal of 64 × 256 bytes allowed 16 KiB of scopes, so some callers' calls could never be held (D-20-23).

### 7.1 The webhook verifier's clock (carry 7, also 20-07) **[PUBLIC, STABLE]**

- **Today.** `verifyHoldWebhook` removes `seen` entries past their time, then checks staleness against the receiver's clock as it reads now (`src/events/verify.ts:136`, `:162`, `:175`). A receiver clock that runs ahead, removes an entry, then steps back can accept a replay of that delivery inside the tolerance window.
- **From 20-07.** The verifier keeps the highest clock reading it has seen for each `seen` map (a `WeakMap` keyed by the caller's map, inside MCPack).
  - A delivery is `stale` when its timestamp is more than `toleranceSeconds` from the receiver's clock now, or more than `toleranceSeconds` behind that highest reading.
  - Entries are removed only when they are past their time on the highest reading.
- **No signature change.** Nothing new appears in `seen`. A new map starts with no history, as today.
- See open item 6.

---

## 8. The rest of Q4

### 8.1 4b: `budgetKey` is renamed `quotaKey` **[PUBLIC, STABLE]** (20-14)

```ts
interface Principal {
  /** Stable across token refresh: issuer, tenant, subject, clientId. Plans and quotas key on this. */
  readonly quotaKey: string;      // was budgetKey (src/contracts.ts:30)
}
```

- **Same value.** It is `JSON.stringify([issuer, tenant, subject, clientId])` (`principal.ts:108`, `static.ts:42`). No stored digest, pseudonym (`principalKey`), MAC (`src/crypto/request-state.ts`) or state key changes.
- **Read fallback.** A sealed request in an existing journal names `budgetKey`. When it is read, a principal with `budgetKey` and no `quotaKey` is read as `quotaKey`. Writers write `quotaKey` only. 20-14's test: a journal from `main` before the rename, with a held call, restarts and runs it.
- **No fallback for custom resolvers.** A resolver that returns `budgetKey` is refused like any malformed principal. That is acceptable on unreleased `main` and is listed in Appendix B.
- **The 30 references in `src/` and the one in the CHANGELOG** are renamed. "Budget" stays only where it means a latency budget (`fsyncBudgetCeilingMs`, `metrics().journal.fsyncProbe.budgetMs`).

### 8.2 4a: `StateStore` stays **[INTERNAL]**

`StateStore`, `CommitBatch`, `Versioned`, `RecoveryReport`, the file store and the lock module stay unexported, as in 19-FORMAT-DRAFT §10. v1 says so, and that the storage contract is published with cluster mode.

### 8.3 4d: SHA-384 only

- **2.0 writes SHA-384 only** (`src/serve.ts:1483`). No configuration chooses another method.
- **Reading.** `HashAlg` keeps `'sha256' | 'sha384' | 'sha512'` for reading and verifying: `verifyEvidenceChain` and `mcpack journal verify` accept all three.
- **`policyHash` is a fixed SHA-384 identifier,** not a hash setting.
- **v1 drops ADR-004 v0's "A deployment may still choose SHA-256"** (decision 9, v0 line 140). A configurable method, and threading it through the gate (carry 4), come later as an addition.

### 8.4 4e: the self-approval wording

- **Remove "the rulebook allowed"** from:
  - ADR-004 v0 line 83 and the `ApprovalEvidence.selfApproval` comment (v0 line 547, `src/state/store.ts:89`);
  - `src/approvals/rule-ar.ts:178, 227, 260`.
- **New wording:** "`selfApproval` is always `false` in 2.0. Self-approval is refused (ADR-003 §5.2); the field stays so a later release can record an allowed one."
- **The internal, default-off `selfApprovalRoles`** (`src/gate.ts:272`) stays internal.

### 8.5 4f: plan revoke

There is no plan-revoke command or route in 2.0. v1's "Not in v1" section names it for 2.1: an approver route, an evidence record, an operator command and their authorisation, all additive.

### 8.6 4c: rule IDs and fact names **[DOCUMENTED]**, with a 2.x rule

- **Record shapes** are [PUBLIC, STABLE] (§4).
- **Rule IDs and fact names** are [DOCUMENTED] with one rule: 2.x may add them, never rename or remove them, and a reader must ignore ones it doesn't know.
- **The catalogue.** `docs/evidence-rules.md` ("Evidence vocabulary" in the nav) lists:
  - every rule ID core writes (about 120 literals by a rough count, plus templates such as `raw_scan.<reason>` and `hold.<outcome>`: `raw_scan.*`, `args.*`, `target.*`, `plan.*`, `hold.*`, `approval.*`, `dead_letter.*`, `engine.*`, `evidence.*`, `journal.*`, …), with its phase or phases and its meaning;
  - every built-in fact name: `effect`, `measure`, `unit`, `cumulative`, `target`, `target.<path>`, `target.<n>`, `mixedScript`, `nonAscii` (`src/holds/admit.ts:141-184`);
  - and says that a rulebook's own rule IDs appear as written.
- **The test that pins it.** `test/evidence-vocabulary.test.ts` reads `src/` with the TypeScript compiler, as `test/guards.test.ts` does. It collects every rule-ID literal and template, and fails:
  - when the catalogue lacks one;
  - when an ID or fact name in the last release's frozen list is missing from the code or the catalogue. The list is `test/fixtures/evidence-vocabulary-2.0.0.json`, written once at the 2.0.0 release and never edited; each later release adds its own frozen list.
- **Built by:** 20-15, with one audit pass over rough names before the catalogue is published.

---

## 9. Metrics (Q6) **[PUBLIC, STABLE]** (20-10)

Two fields are added to `MCPackMetrics` (`src/metrics.ts`). `v` stays `1`.

```ts
readonly clock: {
  // … existing fields (src/metrics.ts:60-67) …
  /** Clock evidence records lost: `raised` or `cleared` records the store refused twice (when written and once more with the next batch), and at a clean shutdown those not confirmed written by the close deadline or not tried because the store had failed. Count since this copy started. */
  readonly recordsLost: number;
};
readonly duties: null | Readonly<Record<'listener' | 'events' | 'drain' | 'sweep' | 'compaction', {
  readonly held: boolean;
  readonly epoch: number;
  readonly takeovers: number;
  /** This copy's writes for the duty refused because the duty's record had changed since the copy read its fence: another copy's compaction restated it, or another copy took the duty. Counted when the duty's re-read confirms it (carry 27); refusals for other reasons aren't counted. Count since this copy started. */
  readonly fenceRefusals: number;
}>>;
```

- **`recordsLost`** is today's internal `gate.clockMetrics().recordsLost` (`src/gate.ts:494-501`).
- **`fenceRefusals`** is today's internal `DutyHandle.fenceRefusals` (`src/journal/duties.ts:388-392`).
- **Wiring the compaction duty (20-10).** Its fenced commits (`settleKept`, the compaction itself) don't report refusals yet (20-02 deviation 5). 20-10 wires them to `fenceRefused`, so the field is true for all five duties.
- **The listener duty** makes no fenced commits; its count stays 0. v1 says so.
- **Compaction's write-lock hold** stays internal until incremental compaction is decided.

---

## 10. Appendix B: breaking changes on unreleased `main` in this draft

For Phase 22's migration guide. None affects 1.1.x users beyond what is already listed in the CHANGELOG's "Upgrade notes (2.0.0 in progress)".

| # | Change | Who notices | Plan |
|---|---|---|---|
| B-20-1 | `Principal.budgetKey` renamed `quotaKey` | Custom `identity.resolver`s and code reading the principal (`MCPackHandlerContext.principal`, engines) | 20-14 |
| B-20-2 | `MCPackHandle.destroy()` returns `Promise<void>` and takes `{ drainMs }` | Code with `no-floating-promises` linting; code that relied on the backend closing at once | 20-11 |
| B-20-3 | Ingress refusal `message` texts change; scan and not-JSON-RPC refusals may echo the request's `id`; scan refusals carry a decision ID | Clients matching on the exact texts `Invalid Request`, `Parse error`, `Message too large`, `Batch requests are not supported`, `Forbidden` | 20-06 |
| B-20-4 | Principals over 128 scopes, 256 bytes a scope or 4,096 bytes in total are refused (401) | Deployments whose issuer puts many scopes in tokens | 20-07 |
| B-20-5 | A run on approval's `approval` record comes before its `authorized` record; a re-dispatch's `dead_letter` before `authorized` | Evidence readers that assumed the old order | 20-08 |
| B-20-6 | A tool error for an `uncertain` execution adds an evidence-only `uncertain` record, and no longer raises a second `hold.uncertain` event or resets the dead letter's retention | Hold-event consumers that counted two events | 20-08 |
| B-20-7 | `fileEvidenceSink`'s checkpoint store rejects a malformed checkpoint or one for another deployment (it used to answer by the chain rule alone) | Only misuse; MCPack never sends these | 20-09 |
| B-20-8 | `verifyHoldWebhook` refuses as `stale` a delivery more than the tolerance behind the highest receiver-clock reading it has seen for that `seen` map (§7.1; carry 7) | Receivers whose clock steps back by more than the tolerance; they refuse deliveries until it recovers | 20-07 |
| B-20-9 | ADR-004 v0's `Hold`, `Plan`, `PlanStatus`, `ApprovalGrant` become [INTERNAL] (none was exported) | Nobody in code; adapter authors reading v0 | 20-15 |
| B-20-10 | v0's "may still choose SHA-256" withdrawn for 2.0 | Nobody in code (it was never configurable) | 20-15 |

These are additive and not breaking:
- the `./conformance` export;
- `manifestToolPins` and `ManifestToolEntry`;
- `readFileSinkRecords`;
- `ApproverClientOptions.journal`;
- `listener.whenActive`;
- the two metrics fields;
- `mcpack manifest pins` and `mcpack keys init`;
- `PERSISTED_LIMITS`' three new keys;
- the rule ID `hold.after_uncertain`.

---

## 11. Open items for the board

1. **Engine output over the caps.**
   - The code drops rules past 16 (critical hits kept) and scores past 16 (`risk-engine.ts:204-211`).
   - The comment on `PERSISTED_LIMITS` (`src/contracts.ts:98`) says over-cap output is an engine error, which fails closed.
   - **Recommendation:** keep the code's behaviour and fix the comment in 20-14. Failing a whole decision because an engine reported a 17th low-severity rule would turn a verbose engine into an outage, and critical hits are never dropped.
2. **`destroy()`'s default `drainMs`.**
   - **Recommendation: 5,000 ms.** It is long enough for a healthy sink to take a few batches, and short enough to fit a typical 30 s stop grace period with room for the journal's close.
   - 0 keeps today's behaviour.
3. **How the `id` is found, and which values are echoed.**
   - D-20-17 says the `id` is echoed when the message was "parsed as JSON-RPC". The raw scan refuses before anything is parsed, and parsing a message the scan refused (a duplicate key, a 200-deep nesting) is what the scan exists to avoid.
   - D-20-17's draft also allowed strings with no control, invisible or BiDi characters.
   - **Recommendation:** the bounded top-level extractor of §6.2, which reads only the top level of the raw bytes, and printable ASCII only. It needs no parse of hostile input and no Unicode tables on the refusal path, and it covers the integer and short ASCII IDs clients use. Any other ID gets `null`.
4. **Where the decision ID goes** in a JSON-RPC error.
   - **Recommendation:** the message suffix ` (decision dec_…)` only, as tool refusals do, with no `error.data`. One format everywhere, and nothing new for clients to parse.
5. **The scope-limit operator line**, once per process per issuer.
   - **Recommendation:** as written in §7.
   - The alternative is no line: refused callers would then look like any bad token, and an operator would have no way to see why a whole identity provider stopped working.
6. **Where the webhook verifier keeps its highest clock reading** (§7.1).
   - The options: (a) a `WeakMap` inside MCPack keyed by the caller's `seen` map; (b) a reserved entry in `seen`; (c) a new option the caller passes.
   - **Recommendation: (a).** No signature change, nothing new for receivers to skip when they iterate `seen`, and the same lifetime as `seen` itself. A receiver that rebuilds `seen` after a restart starts with no history, which is today's behaviour.

## 12. What the board signs in 20-01

1. **The adapter contracts** (§2): the behaviour rules, the `location` split and the closed `Checkpoint`.
2. **The conformance suite's API and checks** (§3), including `notChecked` for missing hooks.
3. **The evidence amendment** (§4.4) and the `toolError` shape (§4.2).
4. **The helpers' signatures, CLI usage and exit codes** (§5).
5. **The ingress texts and the `id` rule** (§6).
6. **The identity limits and their operator line, and the webhook verifier's clock** (§7, §7.1).
7. **§8.1–§8.6 and the metrics** (§9).
8. **Appendix B.**
9. **Open items 1–6.**

*Format: 20-01 records the sign-off by changing this file's status to SIGNED OFF with the date and any changes, as 19-02 did.*
