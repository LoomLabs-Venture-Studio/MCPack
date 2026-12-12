# Phase 20: Contracts draft (D-20-03, plan 20-01)

**Status:** SIGNED OFF by the board on 2026-12-11 (plan 20-01), as written, with no changes. Open items 1–5 (§11) take the recommendations; the four changes noted for the board's attention are accepted. Written 2026-12-11, after the board's answers to Q1–Q10 (`20-CONTEXT.md`, "Board answers"; D-20-23). Revised the same day after two rounds of independent review (D-20-21) and the CTO's decisions on them; §13 answers every finding of both rounds.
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

The conformance suite is versioned (§3.1). Phase 21 raises its version when it adds checks for these.

---

## 2. The adapter interfaces (v1)

The exact types as they ship. Types live in or move to `src/contracts.ts` (20-14), with re-exports from where they are today.

### 2.1 `RiskEngine` **[PUBLIC, STABLE]**, `evaluateResponse` **[PROVISIONAL]**

The types are unchanged from the code (`src/engine/risk-engine.ts:21-145`): `Outcome`, `Severity`, `RuleHit`, `Limits`, `Decision`, `PlanView`, `CallContext`, `PlanRequest`, `PlanContext` and `RiskEngine`. One change: `CallContext.principal` carries `quotaKey` (§8.1). v0 differs from the code in `Limits.measure`, `CallContext.target[]` and `usedInWindow`; v1 is the code.

Two constants are added to `src/contracts.ts` **[PUBLIC, STABLE]** (rule 8): `RESERVED_RULE_PREFIXES` and `RESERVED_RULE_IDS`.

**The behaviour an engine must meet:**

1. **Deterministic.**
   - The same context gives the same `outcome`, `scores`, `rulesFired` and `hold`.
   - Changing only `decisionId` changes none of them. Changing only `now` changes none of them, unless the engine documents a time rule.
   - An engine must not read the wall clock (`Date.now`, `new Date()`) or keep state between calls that changes a decision. It may read `ctx.now`.
   - Why it matters: a run on approval evaluates the stored request again, with a new `decisionId` and a later `now` (`src/approvals/run.ts:353-367`):
     - `allow` lets the run go ahead;
     - `deny` ends the hold (`rules_changed`, rule `rules.deny`);
     - `hold` must fire exactly the recorded rule IDs and approver role (FU-13), or the hold ends (`rules.other_hold`);
     - an engine failure (`engine.timeout`, `engine.error`) refuses that decision (`approval.engine_unavailable`) and leaves the hold pending.
2. **Read-only input.** An engine must not change the context. Core may pass deep-frozen objects; the suite does (§3.4 D1).
3. **Time limit: 5,000 ms** (`DEFAULT_ENGINE_TIMEOUT_MS`, `risk-engine.ts:162`; not configurable in 2.0).
   - At the limit, core aborts `signal`, ignores any later answer, and records the decision as `deny` with rule `engine.timeout` (severity `critical`).
   - An engine should stop work when `signal` aborts.
4. **Throws and malformed output fail closed** (`runEngine`, `risk-engine.ts:278-310`). A throw, a rejected promise, or output that isn't well-formed is a `deny` with rule `engine.error`. Well-formed means:
   - `outcome` is `allow`, `deny` or `hold`.
   - `rulesFired` is an array of `{ id, severity?, detail? }`:
     - `id`: 1–64 UTF-8 bytes, no lone surrogate, not reserved (rule 8);
     - `severity`: `low`, `medium`, `high` or `critical`;
     - `detail`: a string of at most 1,024 UTF-8 bytes, no lone surrogate.
   - `scores` is an object of finite numbers, keyed by strings of 1–64 UTF-8 bytes with no lone surrogate.
   - With `outcome: 'hold'`, `hold` is absent or an object:
     - `hold.approverRole`, when given, is a role in `config.roles` (so at most 64 bytes), the same rule as a rulebook's `hold.approverRole` (`src/rulebook/validate.ts:268-281`). The suite checks membership only when it is given the roles (§3.3);
     - `hold.reason`, when given, is a string of at most 256 UTF-8 bytes, no lone surrogate.
   - Each field is read once, so getters can't change an answer after the check.
   - New in 20-05: the lone-surrogate checks, the `detail` and `hold.reason` caps, and the `hold` checks. Today a malformed `hold` is coerced: a missing reason becomes `'engine'` and a non-string role is dropped (`risk-engine.ts:215-223`).
5. **`critical` never allows.** An `allow` with any `critical` hit is recorded as `deny` (`risk-engine.ts:214`).
6. **Caps.**
   - Core keeps the first 16 rules in the engine's order. When a `critical` hit would fall past the 16th, core keeps every critical hit first, then the others in order, up to 16.
   - Core keeps the first 16 scores in sorted key order. The rest are dropped (`risk-engine.ts:200-211`).
   - When an engine's output is cut, core logs one operator line per engine `name@version` per process **[DOCUMENTED]**. The name and version are display-escaped:

     ```
     MCPack: risk engine "<name>@<version>" returned more than 16 rules or 16 scores; the extra ones were dropped (critical rules are kept). This is logged once per engine version.
     ```

   - 20-14 fixes the comment on `PERSISTED_LIMITS` (`src/contracts.ts:98`), which says over-cap output is an engine error.
7. **Core owns the record.** Core writes its own `decisionId`, `policyHash` and `engine { name, version }` into the decision, whatever the engine returns (`sanitise`, `risk-engine.ts:189-233`).
8. **Reserved rule IDs.** Core's own rule IDs sit under fixed prefixes, so evidence can tell them from an engine's. A configured engine's rule ID is malformed (`engine.error`) when:
   - it equals an entry of `RESERVED_RULE_PREFIXES`, or starts with an entry followed by `.`. The entries: `approval`, `args`, `call`, `call_tool`, `caller`, `clock`, `dead_letter`, `engine`, `evidence`, `gate`, `hold`, `journal`, `mcpack`, `measure`, `plan`, `quota`, `raw_scan`, `response`, `role`, `rules`, `run`, `schema`, `settlement`, `target`, `tool`, `watch`;
   - or it equals an entry of `RESERVED_RULE_IDS`, core's rule IDs without a prefix (today only `record_too_large`).

   Notes on the lists:
   - `call_tool` is its own prefix: core writes `call_tool.shape` (`src/gate.ts:1169`), and neither `call` nor `tool` matches it.
   - `watch` and `response` are reserved for Phase 21's watch mode and response hook. Core writes neither yet.
   - **How the lists change.** 20-15's catalogue audit (§8.6) checks them against the code. Until 2.0.0 it may add or remove entries. From 2.0.0 entries are only added, never removed. Core puts a new rule ID under an existing prefix where it can. A new prefix is named in the CHANGELOG, because an engine rule ID under it becomes malformed.
   - Engines are advised to put their own rule IDs under a prefix of their own, such as their name.
   - The built-in rule engine is core's own and isn't checked. Rulebook condition IDs: open item 3.
9. **`detail` and `hold.reason` are dropped in 2.0.** Neither reaches evidence nor the wire: caller records carry rule IDs only (`src/pipeline/stages.ts:761`, `src/journal/format.ts:551-556`). Their caps keep a later release free to store them.
10. **`evaluatePlan` is optional.** Without it, a plan passes the engine (`risk-engine.ts:284-286`). With it, the same rules apply.
11. **The engine runs only for a call that passed** the role check, the static hard rules and the plan checks (ADR-003 §1).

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

**What the drain sends** (`src/evidence/drain.ts:20-48`, `:396-460`):
- **Batch shape.** Batches of at most 1 MiB of records, in `evidenceSeq` order, contiguous after the last acknowledged record, one `write` at a time. A batch may start below what the sink holds (a replay).
- **Timing.**
  - Each `write` gets `evidence.sinkTimeoutMs` (default 10,000 ms; 100–600,000). Past it, core aborts `signal`.
  - The drain writes at most once a second, unless 512 KiB or more is waiting (`drain.ts:400-412`). The final drain at shutdown doesn't pace (§5.1).
- **Retries.** A `write` that throws, rejects, times out or acknowledges nothing new is a failure. Core sends the same records again with backoff (100 ms doubling to 5 s).

**The behaviour a sink must meet:**
1. **`ackedThroughSeq` is an `evidenceSeq`:** the highest one the sink holds durably after this batch. Durably means it survives the sink's own crash or restart. Acknowledging before then is non-conforming. The suite can't detect it (§3.6).
2. **Never above what it holds** (I5).
   - Core counts an answer at or below what it already holds as a failure, and sends the records again after backoff (`drain.ts:432-436`).
   - Core counts an answer above the batch's last record as that record.
3. **Idempotent by `evidenceSeq`** (I1–I4). A record at or below what the sink holds is skipped, so a replay leaves each record once, also across a new instance over the same storage.
4. **Stores records exactly as given**, in `evidenceSeq` order.
   - A sink must not reject, drop or rewrite a field it doesn't know. Phase 21 adds optional fields (§4.2) (O3).
   - `verifyEvidenceChain` must pass over what the sink returns (O1).
   - `ts` may go down between records (a clock reset, O2). Order follows `evidenceSeq`, never `ts`.
5. **Fails closed.**
   - An already-aborted `signal` must make `write` reject, or resolve without acknowledging any new record (S1).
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

1. **One chain per deployment.** A store serves one deployment's chain; `latest` and `append` concern that chain only.
   - A `'remote'` store is configured with its deployment.
   - A `'local'` store may learn its deployment from its first accepted append. The reference file store does: `fileEvidenceSink` takes no deployment. From then on it refuses every other deployment's checkpoint.
2. **Compare-and-append** (`appendVerdict`, `src/evidence/checkpoint.ts:217-221`), which applies only to a well-formed checkpoint for this deployment (rule 5):

   | Case | Answer |
   |---|---|
   | The store holds nothing and `cp.prev` is null | Append, `{ ok: true }` |
   | `cp` is canonically equal (RFC 8785) to the latest | `{ ok: true }` again (an idempotent acknowledgement) |
   | `cp.prev` is the latest's digest, `cp.seq` is greater and `cp.evidenceSeq` is no smaller | Append, `{ ok: true }` |
   | Anything else | `{ ok: false, reason: 'conflict' }`, with the history unchanged. This includes a fork (`cp` extends an older checkpoint) |

   - The latest's digest uses the latest's own `setting.alg` (`checkpointDigest`, `checkpoint.ts:202`), not a fixed method.
   - `ts` is not part of the rule: a lower `ts` that extends the latest is accepted (C4).
   - Resolving `ok: true` is the acknowledgement: the checkpoint is then durable.
3. **`latest`** returns the last acknowledged checkpoint, canonically equal to what was appended (R1), also from a fresh instance (R2). It returns null only when the deployment's chain is empty.
   - A store that can't read its data must reject, never answer null (X1). Null means "empty", and startup would then refuse unless the operator confirms a fresh store (`enableCheckpointsAtSeq`).
4. **Failures reject.**
   - A failed append rejects and never answers `ok` (X2).
   - An already-aborted `signal` makes either call reject, with the history unchanged (X3).
   - A local store never returns a torn append from `latest` (X4).
   - Wrong credentials make calls reject, not answer null (R4).
5. **Refusals of bad input** (Q2; D-20-23 (2)).
   - `append` rejects, and never answers `ok` or `conflict`, when:
     - `cp` fails `checkpointProblem` (`checkpoint.ts:234-252`: exactly the ten fields, `v: 0`, digests, `evidenceSeq ≤ seq`, a `sha384` policy hash) (V1);
     - or `cp.deployment` isn't the deployment the store serves (V2).
   - The rejection is an `Error` with a fixed message. It never quotes the checkpoint's keys or values.
   - `checkpointProblem`'s messages become fixed texts in 20-09. Today three of them quote input: the value, its keys, and the value of `v` (`checkpoint.ts:235-241`). The new texts:
     - `it is not an object`;
     - `its fields are not exactly the ten Checkpoint fields`;
     - `v is not 0`;
     - the other checks keep their existing fixed texts.
   - **Order.**
     - The shape check runs first, before any read, lock or file creation.
     - The deployment check uses the latest checkpoint the store reads for the chain rule, before anything is written.
     - A refused checkpoint never creates a file or changes the history.
   - `conflict` keeps one meaning: your view of the latest checkpoint is stale.
6. **Appenders and isolation, by `location`** (Q2):
   - **`'local'`: one appender.**
     - Only one process appends at a time. In MCPack that is the copy holding the drain duty and its lock.
     - Concurrent appends on one instance must still give exactly one `ok` (C5).
     - Two instances over one storage are not required to serialise (C6 doesn't apply).
     - A local store holds one deployment (rule 1; R3, V2).
     - A local store is never the off-machine tamper alarm (ADR-001 §4.8).
   - **`'remote'`: several appenders.**
     - Two instances appending concurrently to the same chain must give exactly one `ok` (C6).
     - Stores opened for two deployments on one storage never see each other's checkpoints (R3, V2).
     - Only a remote store counts as the off-machine tamper alarm (ADR-001 §4.8). The alarm detects a rolled-back journal at startup; enforce mode never waits on the store to decide a call.

**The reference store** is `fileEvidenceSink({ dir }).checkpoints` (`file-sink.ts:265-358`), `location: 'local'`. Today its `append` runs only `appendVerdict` (`file-sink.ts:322`), with no shape or deployment check. 20-09 adds rule 5's checks.

### 2.4 `Checkpoint` **[PUBLIC, STABLE]**, closed

The type is unchanged (`src/evidence/sink.ts:41-56`): `v: 0`, `deployment`, `seq`, `head`, `evidenceSeq`, `evidenceHead`, `policyHash`, `setting`, `ts`, `prev`.

**Forward compatibility (carry 11):**
- `Checkpoint` is closed. It has exactly these fields, and 2.x adds none.
- A checkpoint's digest (`prev` of the next one) covers its canonical JSON. A new field would make old and new gates disagree on every digest.
- A change to the shape is `v: 1`. A gate that reads a `v` it doesn't know from `latest()` refuses startup, naming the version: it fails closed.
- Startup already refuses anything that fails `checkpointProblem` (`readLatestCheckpoint`, `checkpoint.ts:456-472`).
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
  - Checks run one after another, because D4 replaces `globalThis.Date`.
  - The suite runs core's drain with fast timings of its own (no pacing, short backoff). They aren't options, so the drain's scheduling stays internal.
- **One process.** Everything runs in the caller's process (§3.6).
- **Versions.** `SUITE_VERSION` is `1` and `CONTRACTS` is `'adr004-v1'` in 2.0.0 (D-20-07). Both are typed `number` and `string`, so a later suite can raise them without breaking typed callers. Phase 21 raises the suite version when it adds response-hook and watch-mode checks.

### 3.2 Exports

```ts
export const SUITE_VERSION: number;   // 1 in 2.0.0
export const CONTRACTS: string;       // 'adr004-v1' in 2.0.0

/** Later suites add properties: readers ignore values they don't know. */
export type ConformanceProperty =
  | 'determinism' | 'fail_closed' | 'record_ordering' | 'idempotent_ack' | 'buffer_draining'
  | 'compare_and_append' | 'read_back' | 'isolation' | 'validation'
  | (string & {});

export interface CheckResult {
  /** §3.4, e.g. 'D1', 'C5'. Later suites add IDs: readers ignore ones they don't know. */
  readonly id: string;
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
  readonly suiteVersion: number;
  readonly contracts: string;
  readonly kind: 'risk_engine' | 'evidence_sink' | 'checkpoint_store' | (string & {});
  /** The engine's "name@version", the sink's name, or "<location> checkpoint store"; options.label overrides. */
  readonly subject: string;
  /** True only when every required check that applies ran and passed. */
  readonly ok: boolean;
  /** Required checks that apply but didn't run, each with why (a hook wasn't given). Non-empty means ok is false. */
  readonly notChecked: readonly { readonly id: string; readonly reason: string }[];
  readonly results: readonly CheckResult[];
}

export function checkRiskEngine(engine: RiskEngine, options?: RiskEngineCheckOptions): Promise<ConformanceReport>;
export function checkEvidenceSink(open: SinkOpener, options: EvidenceSinkCheckOptions): Promise<ConformanceReport>;
export function checkCheckpointStore(open: StoreOpener, options?: CheckpointStoreCheckOptions): Promise<ConformanceReport>;

/** A valid, deep-frozen CallContext, with defaults for every field not given (a static principal, role 'agent', a tool 'sample_tool'). */
export function callContext(partial?: Partial<CallContext>): CallContext;
/** The same for PlanContext. */
export function planContext(partial?: Partial<PlanContext>): PlanContext;
/** `count` valid, chained evidence records (both chains, real hashes), seeded; for a sink's own tests. */
export function sampleEvidenceRecords(count: number, options?: SampleRecordOptions): { readonly records: readonly EvidenceRecord[]; readonly setting: HashSetting };
/** Plain text, one line per check, failures first; for a CI log. `subject` and messages are display-escaped. */
export function formatReport(report: ConformanceReport): string;
```

**What `ok` means.**
- `ok` is true only when every required check that applies to the adapter ran and passed.
- A required check whose hook wasn't given doesn't run. It is listed in `notChecked` with the reason, and `ok` is false. The hooks are `fault` for S3, X1 and X2, and `fault.tearNextAppend` for X4.
- Some checks don't apply to an adapter. Each is reported `skip` with a message saying why, and doesn't count against `ok`:
  - C6 and X4 by `location` (§3.4);
  - R4 for a local store, or a store declared to have no credentials;
  - the plan checks for an engine without `evaluatePlan`;
  - F3 without `mustNotAllow`, and PF3 without `mustNotAllowPlans`. They test the author's own policy, not the contract, so a missing input is not a gap in the check. Given their input, they are required.
- Advisory checks never affect `ok`.

### 3.3 Options

```ts
interface RiskEngineCheckOptions {
  readonly contexts?: readonly CallContext[];     // default: 200 generated (seeded)
  readonly plans?: readonly PlanContext[];        // default: 50 generated, when the engine has evaluatePlan
  readonly mustNotAllow?: readonly CallContext[];      // F3; without it F3 is skipped, not counted against ok
  readonly mustNotAllowPlans?: readonly PlanContext[]; // PF3; the same
  /**
   * The names in config.roles. Given: F1 checks that hold.approverRole is one of them.
   * Not given: F1 checks only its shape (1–64 UTF-8 bytes, no lone surrogate, not an Object.prototype member name).
   */
  readonly roles?: readonly string[];
  readonly repeats?: number;                      // D1; default 5, 2–100
  readonly stubWallClock?: boolean;               // D4; default true; false skips D4 (advisory)
  readonly seed?: number;                         // default 1
  readonly label?: string;
}

/** Storage the suite names. The same `storage` must reach the same data, through a new instance each call. */
interface SinkPlace { readonly storage: string }  // [a-z0-9-]{1,32}
type SinkOpener = (place: SinkPlace) => EvidenceSink | Promise<EvidenceSink>;

interface EvidenceSinkCheckOptions {
  /** Required: what the storage holds, in its order. */
  readonly readBack: (place: SinkPlace) => Promise<readonly unknown[]>;
  /** Make the storage fail and recover. Needed by S3 (else ok is false); B1 then also runs with its first two writes failing. */
  readonly fault?: (place: SinkPlace) => { down(): void | Promise<void>; up(): void | Promise<void> };
  readonly backlogBytes?: number;                 // B1; default 3 MiB (above two batches); 2 MiB–512 MiB
  readonly sinkTimeoutMs?: number;                // B2's bound; default 10,000, as core's; 100–600,000
  readonly seed?: number;
  readonly label?: string;
}

interface StorePlace { readonly storage: string; readonly deployment: string } // deployment: [A-Za-z0-9._-]{1,64}
type StoreOpener = (place: StorePlace) => CheckpointStore | Promise<CheckpointStore>;

interface CheckpointStoreCheckOptions {
  /** Needed by X1 and X2; tearNextAppend by X4 (local stores). Missing, those checks don't run and ok is false. */
  readonly fault?: (place: StorePlace) => { down(): void | Promise<void>; up(): void | Promise<void>; tearNextAppend?(): void | Promise<void> };
  /** R4 (remote stores): a store for `place` opened with wrong credentials; null states the store has no credentials. */
  readonly wrongCredentials?: ((place: StorePlace) => CheckpointStore | Promise<CheckpointStore>) | null;
  readonly seed?: number;
  readonly label?: string;
}

interface SampleRecordOptions {
  readonly seed?: number;
  readonly setting?: HashSetting;                 // default { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' }
  /** Make ts go back by this many ms at the middle record (a clock reset), as O2 uses. */
  readonly clockStepBackMs?: number;
  /** Add `"conformanceProbe": 1` to every caller record, inside both chains, as O3 uses. No MCPack record ever uses this key. */
  readonly probeField?: boolean;
}
```

**Rules for openers and hooks:**
- **The opener** is called once for each instance the suite needs. It may be called several times with the same `storage`: I4, R2, C6, R3 and V2 do. It must return a new instance over the same data each time.
- **Closing.** The suite calls `close()` on every sink it opened, in `finally`. `CheckpointStore` has no `close()` in v1. An author whose store holds resources tracks the places its opener saw, and cleans up after the report.
- **Errors.** The suite never throws for an adapter's fault. It throws `MCPack: …` only for invalid options, including an empty `contexts`, `plans`, `mustNotAllow`, `mustNotAllowPlans` or `roles` array, which would pass vacuously or refuse every role.
- **S2's abort.** The suite aborts the signal after `write` was called and before it settles (on the next macrotask). Whether the sink was mid-write is up to its timing. The check is the state after the replay.

### 3.4 The checks

Level "required" unless marked advisory (D-20-04). Each check runs on fresh storage.

**Risk engine** (every context and plan given to the engine is deep-frozen):

| ID | Property | Asserts |
|---|---|---|
| D1 | determinism | Each context is evaluated `repeats` times, and a `structuredClone` of it (not frozen) once. All answers are deep-equal on `{ outcome, scores, rulesFired, hold }`. Afterwards the clone still deep-equals the original: nothing was changed |
| D2 | determinism | Changing only `decisionId` changes none of them |
| D3 | determinism | The corpus evaluated shuffled and 8 at a time gives the same result per context as D1 (no hidden state) |
| D4 *(advisory)* | determinism | `globalThis.Date` is replaced by a subclass shifted +1 h, then −3 s, so both `Date.now()` and `new Date()` move. The results are the same. Skipped with `stubWallClock: false` |
| D5 *(advisory)* | determinism | `ctx.now` + 1 h gives the same results. An engine with a documented time rule fails it knowingly |
| F1 | fail_closed | The engine's raw output, before core's checks, is well-formed by §2.1 rule 4: the `hold`, `approverRole` (its shape, and membership in `roles` when given), reserved IDs, lone surrogates and caps on `detail` and `hold.reason`. It is never `allow` with a `critical` hit. Through `runEngine`, nothing becomes `engine.error` or `engine.timeout` |
| F2 | fail_closed | Every call settles within 5,000 ms. Measurements (advisory): p50 and p99 ms |
| F3 | fail_closed | No `mustNotAllow` context is allowed, through `runEngine`. Runs only when `mustNotAllow` is given (§3.2) |
| F4 *(advisory)* | fail_closed | Called with an already-aborted signal, the engine settles within 100 ms, by rejecting or by resolving with any outcome but `allow`. Core ignores what an aborted call returns, so F4 checks that the engine stops work, not safety |
| F5 *(advisory)* | fail_closed | No output has more than 16 rules or 16 scores (core would drop the rest, §2.1 rule 6) |
| PD1–PD3, PF1–PF3 | as D1–D3, F1–F3 | The same over `plans`, through `evaluatePlan`. PF3 uses `mustNotAllowPlans` and runs only when it is given. They don't apply to an engine without `evaluatePlan` |

**Evidence sink** (`sampleEvidenceRecords` gives the records; "raw answer" means the sink's own `ackedThroughSeq`, before core clamps it):

| ID | Property | Asserts |
|---|---|---|
| I1 | idempotent_ack | The same batch sent twice: both raw answers are its last `evidenceSeq` |
| I2 | idempotent_ack | A batch overlapping what is held: the raw answer is its last record |
| I3 | idempotent_ack | A stale batch, all below what is held: the raw answer is the highest held, never lower. A sink that always answers a huge number fails here and in I5 |
| I4 | idempotent_ack | A new instance over the same storage, given a replay, answers as I1–I3, and `readBack` holds each `evidenceSeq` once |
| I5 | idempotent_ack | No raw answer is above the highest record `readBack` shows |
| O1 | record_ordering | `readBack` is contiguous from 1, ascending, and passes `verifyEvidenceChain` |
| O2 | record_ordering | With a clock reset in the records (`ts` going down), order still follows `evidenceSeq`, and O1 holds |
| O3 | record_ordering | Records carrying an unknown optional field (`probeField`) are stored and read back unchanged, and pass `verifyEvidenceChain` |
| S1 | fail_closed | With an already-aborted signal, `write` rejects, or resolves acknowledging no new record: its raw answer is no higher than the highest record held before the call. A sink that ignores the signal and acknowledges the batch fails. Partial writes are S2's concern |
| S2 | fail_closed | A `write` aborted partway (§3.3), then replayed, leaves each record once, with nothing torn |
| S3 | fail_closed | After `fault.down()`, `write` rejects and never acknowledges. After `up()` and a replay, `readBack` is exactly 1..n |
| B1 | buffer_draining | Core's real drain and buffer run over an in-memory journal stand-in with a `backlogBytes` backlog (the first two writes failing when `fault` is given). Asserts: the buffer reaches 0 bytes; the acknowledgement reaches the head; every batch is at most 1 MiB and contiguous; `readBack` is exactly 1..head |
| B2 | buffer_draining | Required bound: each 1 MiB batch is acknowledged within `sinkTimeoutMs`. A slower sink never drains, and D9 would refuse gated calls. Advisory figures: records per second, and seconds to drain the 256 MiB default buffer |

**Checkpoint store** (sample checkpoints are built with core's digest; V2 and R3 first append deployment A's first checkpoint, so a local store has learned A):

| ID | Property | Asserts |
|---|---|---|
| C1 | compare_and_append | The case table of §2.3 rule 2 (CK-4's cases, `test/checkpoints.test.ts:1168-1201`), run once with a `sha384` setting and once with a `sha512` one |
| C2 | compare_and_append | `latest` is unchanged after every conflict |
| C3 | compare_and_append | A fork (one that extends an older checkpoint) conflicts |
| C4 | compare_and_append | A lower `ts` that extends the latest is accepted |
| C5 | compare_and_append | 32 rounds of two concurrent appends on one instance, both extending the latest, issued in both orders: exactly one `ok` each round |
| C6 | compare_and_append | The same, with two instances over one storage. Required of `'remote'`; doesn't apply to `'local'` (one appender) |
| R1 | read_back | `latest` is canonically equal to the last appended and passes `checkpointProblem` |
| R2 | read_back | A fresh instance returns the same |
| R3 | isolation | `'remote'`: deployments A and B on one storage each see only their own chain. `'local'`: an append for B on A's storage rejects, and `latest` stays A's |
| R4 | read_back | Wrong credentials make both calls reject, never null. Applies to remote stores, unless `wrongCredentials` is null |
| X1 | fail_closed | After `fault.down()`, `latest` rejects, never null |
| X2 | fail_closed | After `fault.down()`, `append` rejects, never `ok`. After `up()`, the history is unchanged |
| X3 | fail_closed | An already-aborted signal makes both calls reject, with the history unchanged |
| X4 | fail_closed | `'local'` only: after `fault.tearNextAppend()`, the torn checkpoint is never returned, and the next append is judged against the last whole one |
| V1 | validation | A checkpoint failing `checkpointProblem` (a missing field, an extra field, `v: 1`, a bad digest, `evidenceSeq > seq`) is rejected: never `ok`, never `conflict`. The history is unchanged. The rejection's message contains none of the sentinel values the bad checkpoint carried |
| V2 | validation | For both locations, an instance serving A (configured with A, or a local store holding A's first checkpoint) rejects a well-formed checkpoint for B: never `ok`, never `conflict`. Both chains are unchanged |

**Why X4 is local only.** A local store writes files, where a crash mid-write leaves a partial line, and the store must cut it (the reference store cuts a torn last line at open). A remote store's append is one request, and the service makes it atomic or not. The suite can't make a service tear a write. X2 (a failed append leaves the history unchanged) and C6 cover how a remote append fails.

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
  // No `fault` hook: S3 doesn't run, so this report has ok: false (see below).
});
console.log(formatReport(report));
process.exitCode = report.ok ? 0 : 1;
```

- **This script can't reach `ok: true`, and exits 1.** Without `fault`, S3 doesn't run: it is listed in `notChecked`, and every other check can pass.
  - No working `fault` hook can be written for the reference file sink from outside. It keeps its newest file open (`src/evidence/file-sink.ts:160`, `:212`) and creates its directory when it is missing (`:174`). So neither removing, renaming nor locking the directory makes `write` fail.
  - A hook that only wraps the sink and rejects while "down" would test the wrapper, not the storage.
  - An adapter author passes a `fault` that takes their own storage down, for example by stopping its database or cutting its network.
- MCPack's own `test/conformance.test.ts` runs the three references with their fault hooks, through the reference file sink's internal I/O seam. It requires `ok` and an empty `notChecked` for each.
- The same file also runs a plain `node` script like the one above, to prove the suite needs no test runner.

### 3.6 What the suite can't prove (stated in v1)

- **Ordering and "held once"** are only as strong as the author's `readBack`.
- **One process.** The suite opens every instance in the caller's process. It can catch a race between instances in one process, not between processes, for example in a remote store.
- **Durability.** It checks read-back after a reopen, not durability across a power loss. It can't prove an adapter syncs before acknowledging.
- **Engine determinism** is checked on the corpus given, not proven.

---

## 4. Evidence changes (Q5) — amends `19-FORMAT-DRAFT.md` §3

### 4.1 5a: the order of a run on approval **[PUBLIC, STABLE]** (built in 20-08)

- **Today.** The batch puts `authorized` first and the approval's own record after it (`src/pipeline/reserve.ts:1058`: `[authorized, ...run.parts.evidence]`; 19-17 O-3).
- **From 20-08:** `[...run.parts.evidence, authorized]`.
  - The `approval` record that starts the run comes before the run's `authorized` record, in the same batch.
  - With several approvers (`alsoApprovedBy`), that is the last approval. Earlier approvals are in their own batches.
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

### 4.3 5c and late results **[PUBLIC, STABLE]** (built in 20-08)

**Today** (`src/holds/hold-store.ts:826-908`, `src/approvals/run.ts:440-482`):
- **A tool error on an `uncertain` execution, on time, is dropped.** A run whose execution the sweep marked `copy_died` (past its deadline) may still answer with a tool error. That answer (outcome `uncertain`, `late: false`) is dropped (`hold-store.ts:855-858`).
- **A late tool error is settled again.** A tool error arriving after the run's own `handler_timeout` (`late: true`) passes that check. It settles the execution again, resets the dead letter's retention, and raises a second `hold.uncertain` event (`hold-store.ts:859-908`; D-20-23 (1)).
- **A result after an operator settled the execution, on time, is dropped.** An operator may settle a dead letter (`settled_done` or `settled_not_done`) while the run is still going. A result that arrives before the run's own timeout (`late: false`) is dropped (`hold-store.ts:840-842`). The quota step treats it as an on-time result and overwrites the operation's status (`run.ts:471`). A late one is recorded.

**From 20-08:**

(a) **A tool error on an execution that is already `uncertain`, late or not:**
- **Which results.** Only results that map to `uncertain`: a tool error from a tool whose `sideEffects` isn't `'none'`. For a `sideEffects: 'none'` tool a tool error maps to `failed` (`run.ts:447-450`), and it settles the dead letter as `failed`, as today.
- The execution's `errorClass` becomes `tool_error`, as today.
- **The result write is guarded.** The tool's result is sealed and stored at the hold's result key (`resultKeyOf`, one per hold) only when both hold:
  - the execution is the hold's latest (`hold-store.ts:869-882`), so an earlier execution's result never overwrites the latest one's;
  - the dead letter hasn't expired (no `tombstoneUntil`). The sweep deletes the request and the result when it expires (`hold-store.ts:1111-1120`), and a result must not come back after that.
- Nothing else changes: the hold's status, the dead letter's retention (`deadLetterUntil`) and the quota operation stay as they are.
- No hold event.
- One evidence record:

  ```ts
  { phase: 'uncertain',
    decisionId: '<the execution's decisionId>.late.uncertain',  // also when late is false: never the first record's '<id>.uncertain' or its evidence key
    outcome: 'allow',
    rulesFired: ['hold.uncertain', 'hold.tool_error', 'hold.after_uncertain', /* 'hold.earlier_execution' when not the latest */],
    holdId, planId, facts /* the hold's, by profile */, principalKey, role, tool, argHash, policyHash }
  ```

- A conflict on that record's evidence key (expected absent) is a no-op, not an error: the record is already written. Each execution gets one tool result, so at most one such record exists.
- A handler timeout or a lost reply after `uncertain` stays dropped (I-2). It adds no information.
- A success (`completed`) after `uncertain` settles the dead letter, as today.

(b) **A tool result after an operator settled the execution** is handled the same whether `late` is true or false. Its record's decision ID is `<id>.late.<phase>`, also when `late` is false.
- **Evidence only,** as today's late path (`hold-store.ts:840-851`): a `completed` record with rules `hold.<outcome>`, the error rule when there is one, and `hold.after_settled_done` or `hold.after_settled_not_done`. The execution, the hold and the quota operation stay as the operator settled them.
- **Except a success after `settled_not_done`.** It contradicts the settlement, and it falls through to the full settlement, as today's late one does (`hold-store.ts:843`, then `:859-908`):
  - the execution becomes `completed`;
  - for the hold's latest execution, the hold becomes `completed` and a `hold.completed` event is raised, and the result is stored under (a)'s guard;
  - the `completed` record carries `settlement.contradicted`;
  - the operation is charged again (RD-13).
- **The quota step.** For these results its `late` conditions are dropped: `!late ||` at `run.ts:471` and `late &&` at `:478`. Otherwise an on-time success after `settled_not_done` would overwrite the `released` operation and never be charged.
  - Its usage change for these results is `charge` for a contradicted success and `keep` for every other result.
  - Today a failed result from a `sideEffects: 'none'` tool after `settled_done` falls back to `release` (`run.ts:478`). That takes back a charge the operator's settlement kept (`dead-letter.ts:704-708`), while the operation stays `completed`. 20-08 makes it `keep`.
- Only a non-result (a handler timeout or a lost reply) is dropped.

**The rule, [PUBLIC, STABLE]:** at most one `hold.uncertain` event per execution.

**Why (a) is an `uncertain` record and (b) a `completed` one.**
- The board decided 5c as an `uncertain` record (Q5): the execution stays `uncertain`, and the record states a second uncertain outcome.
- The after-settled records keep their Phase 18 shape (18-12): the execution is settled, and the record states what the tool answered.
- Readers tell them apart by `hold.after_uncertain` versus `hold.after_settled_*` or `settlement.contradicted`.

**New rule ID:** `hold.after_uncertain` [DOCUMENTED].

### 4.4 The amendment to 19-FORMAT-DRAFT §3, written out

Added after §3.4 as **§3.5 Order and late results [PUBLIC, STABLE]**:

> Records are in `evidenceSeq` order, which is the order the gate decided things. `ts` can go down between records (a clock reset); readers order by `evidenceSeq`. The sequences below are relative orders: other decisions' records can come between them.
> - A direct call: `authorized`, then `completed` or `uncertain`; or `denied`; or `held`, then a `denied` record (`hold.check_back`) for each early check-back.
> - A run on approval: the `approval` record that starts it, then its `authorized` record (in the same batch), then `completed` or `uncertain`.
> - A dead letter's re-dispatch: the `dead_letter` record (`dead_letter.redispatched`), then `authorized`, then `completed` or `uncertain`.
> - A tool error for an execution already `uncertain` adds one `uncertain` record with `hold.after_uncertain`. Each execution raises at most one `hold.uncertain` event.
> - A tool result for an execution an operator settled adds one `completed` record, whether or not it was late. It carries `hold.after_settled_done` or `hold.after_settled_not_done`; a success after `settled_not_done` instead completes the execution, and its record carries `settlement.contradicted`.
> - Readers ignore fields they don't know: Phase 21 adds optional fields (first `toolError?: true` on `completed`).

§3.2's comment on `principalKey` reads "HMAC of the caller's quota key" (§8.1). The value hashed is the same, so no digest changes.

---

## 5. The public helpers (Q3)

### 5.1 A: `handle.destroy()` returns a promise **[PUBLIC, STABLE]** (20-11)

```ts
interface MCPackHandle {
  destroy(options?: { readonly timeoutMs?: number }): Promise<void>;   // was destroy(): void (src/types.ts:574)
}
```

**The call:**
- **One bound.** `timeoutMs` bounds the whole shutdown, apart from the journal's and the backend's own close bounds and a compaction already in progress (below).
  - Default: 5,000 ms (open item 1).
  - Range: a whole number from 0 to 600,000.
  - 0 means no final drain and no waiting for runs.
- **Idempotent.** Every call returns the first call's promise. Later options are ignored.
- **Never rejects, never throws.** A failure in any step is logged as an operator line, and the next step runs.
- **An invalid `timeoutMs`** uses the default and logs one operator line [DOCUMENTED]. Invalid means not a whole number in range, or `options` that isn't an object or has other keys:

  ```
  MCPack: destroy() was given an invalid timeoutMs; it used 5000 ms.
  ```

- **`metrics()` stays readable** after the promise resolves. It returns the last values, including `clock.recordsLost` from the shutdown.

**Today.** Hold events, the gate's sweep timer and the engine's session timers stop. Then the journal and the backend close without anyone waiting (`src/serve.ts:845-855`). Nothing refuses new work: `gate.destroy()` only clears the sweep timer (`src/gate.ts:1320`). `closeJournal` (`serve.ts:1365-1379`) also stops every duty before the drain.

**From 20-11.** The deadlines are measured from the call on the steady clock (`performance.now`). D is `timeoutMs`.

| Step | What happens | Ends by |
|---|---|---|
| 1. Stop taking work | At once (list below). The four other duties start stopping; nothing is awaited | — |
| 2. Runs in flight | Runs on approval and dispatched calls are awaited. When nothing is in flight it takes no time | The runs deadline: start + ⌊D/2⌋ |
| 3. Flush | Only when step 5 will run | The drain deadline |
| 4. Fix the target | The journal head's `evidenceSeq` now | — |
| 5. Final drain | Only when D > 0, a sink is configured and this copy holds the drain duty | The drain deadline: start + ⌊7D/8⌋ |
| 6. Stop the drain | At most one checkpoint attempt, then the drain duty is released | start + D |
| 7. Close the sink | `close()`, awaited | start + D |
| 8. The duty stops, then the journal and the backend | Step 1's duty stops are awaited; then the journal and the backend close together, each with its own bound | Below |

The deadlines run from the start, so time a step doesn't use passes to the next.

**Why runs come first.**
- A run on approval still going at its deadline is left `running`. It becomes a `copy_died` dead letter that only an operator can settle, although its tool may have acted (`hold-store.ts:1094-1103`).
- Evidence the final drain doesn't send is not lost: the next drain holder sends it.
- Runs and calls that finish in step 2 write their `completed` or `uncertain` records before step 4 fixes the target, so the final drain sends them.

**Step 1, stop taking work:**
- **A closing flag.** The gate sets it at once, with or without a journal.
- **New calls.** `callTool` checks the flag first, before it looks at the tool's name. So every new tool call gets the generic refusal `Refused. (decision dec_…)`: direct calls (`search_tools` too), `call_tool`, and `declare_intent`, direct or as `call_tool`'s inner name.
  - When evidence is configured and the principal is usable, a `denied` record with rule `gate.closing` is written before the answer, as for other refusals. From step 8 on, nothing is recorded.
  - It doesn't use the generation drain's hook (`serve.ts:778-781`), which is only the precedent. That hook exists only with a journal, and `declare_intent` never consults it (`gate.ts:1135-1138`).
- **Approvals.** `handle.approvals` `decide` and `act` check the same flag first. They answer `{ ok: false, reason: 'journal_unavailable' }`, with or without a journal, as a draining copy answers today (`serve.ts:906-909`). The approver API answers 503 `journal_unavailable`.
- **The approver listener**, when one was created, closes, with or without a journal. No new connection is accepted, and pending `whenActive()` calls reject (§5.6).
- **Hold-event delivery** stops for good, as today.
- **Duties.** The listener, events, sweep and compaction duties start stopping at once, so another copy can take them over. Step 8 awaits their stops:
  - the sweep's stop waits for a sweep in progress, up to `durableWaitTimeoutMs` (`serve.ts:2137-2152`, `:2260`);
  - the compaction's stop waits for a compaction in progress, which can't be interrupted (`src/journal/compaction.ts:1229-1233`).

  Only the drain duty is kept, because its fence guards the drain's position.
- **Timers.** The gate's and the engine's timers stop, as today.
- **No new run on approval** starts, since no decision can start one.

**Step 2, runs in flight.** It waits until the runs deadline for:
- runs on approval (`gate.runsIdle()`, `gate.ts:1312`);
- direct tool calls the gate dispatched. Today only a journal counts them, for the generation drain (`serve.ts:733-735`, `:1446`). 20-11 counts them with or without a journal.

At the deadline:
- **A run on approval still going** is left `running`. Step 8 closes the backend under it, and its outcome may not be written while the journal closes. The sweep of whichever copy next holds the sweep duty marks it `uncertain` (`copy_died`) once its deadline passes (`hold-store.ts:1094-1103`). It then becomes a dead letter for an operator. This is the same as after a crash.
- **A direct call still going** keeps its `authorized` record with no `completed` record, as after a crash. Its caller's request fails when the transport closes.

**Step 3, flush.** The clock records are settled. Then every queued batch is flushed, `durable: false` batches included (`completed` records ride them, `src/pipeline/reserve.ts:908`). Otherwise the drain, which reads only durable batches (`drain.ts:315`), would miss them.

**Step 4, the target.** The final drain sends up to the journal head's `evidenceSeq` at this moment. Records written later, such as refusals of calls that arrive after it, stay in the journal for the next drain holder.

**Step 5, the final drain.** It sends until the first of:
- the sink acknowledges the target;
- the drain deadline passes;
- the drain duty is lost.

It differs from the running drain:
- **No pacing.** It sends each batch at once.
- **Backoff** starts at 100 ms and doubles, but never past the drain deadline.
- **Each write's timeout** is the smaller of `sinkTimeoutMs` and the time left to the deadline. A write still pending at the deadline is aborted.
- **Its position** is committed, through the duty's fence, after each acknowledgement and before it sends again or stops. Today an answer that arrives after `stop()` is discarded (`drain.ts:430`). The final drain sets its stopped state only after that commit.

**Step 6, stop the drain.** The drain stops. The checkpointer makes at most one append attempt, with no retry after a conflict. It runs only if time is left before start + D, and it is aborted at that point. Today's close can wait for an append in flight and then try twice more (`checkpoint.ts:956-963`). Then the drain duty is released.

**Step 7, close the sink.** The sink's `close()` is called. It is awaited until start + D at most; a close still pending then isn't waited for.

**Step 8, the duty stops, then the journal and the backend.**
- **The duty stops** begun in step 1 are awaited until start + D. A stop still pending then isn't waited for, with one exception: a compaction already running is awaited to its end, even past start + D. It can't be interrupted, and the store can't close under it. Its tick may first wait on the checkpoint store's `latest` (`compaction.ts:1099`), for up to its read timeout of 10,000 ms (`:1086`).
- **Then the journal and the backend close, together.** Both run even after start + D.

The two closes:
- **The journal** flushes whatever is still queued, writes the clock records and releases its locks. Its bound is `durableWaitTimeoutMs`: default 2,000 ms, range 100–60,000. This is the store's close deadline (`serve.ts:806`; `src/journal/file-store.ts:2069`).
- **The backend:**
  - proxy mode stops the upstream: up to 2,000 ms after ending its stdin, then up to 2,000 ms after `SIGTERM`, then `SIGKILL` (`src/transport/upstream-stdio.ts:48-61`, `:233-247`);
  - wrap mode closes the in-memory client;
  - build mode has nothing to close.

Then the promise resolves.

**The true worst case** is D plus the larger of the journal's and the backend's bounds, plus a compaction already in progress:

| Mode | Worst case | With the defaults |
|---|---|---|
| Build and wrap | D + `durableWaitTimeoutMs`, plus a compaction in progress | 7,000 ms |
| Proxy | D + max(`durableWaitTimeoutMs`, 4,000 ms), plus a compaction in progress | 9,000 ms |

- **Without a compaction in progress,** both fit a 10-second stop grace, Docker's default.
- **A compaction in progress** adds its checkpoint read (up to 10,000 ms) and the compaction itself, which can take seconds on a journal of 100 MiB or more. Overrunning the stop grace means `SIGKILL`. The journal survives it: compaction is crash-safe.
- **With D = 0,** steps 2, 3 and 5 are skipped, step 6 makes no attempt, step 7 doesn't wait, and step 8 waits only for a compaction already running.

**Other callers.**
- **Startup failures.** The three startup-failure paths call `destroy({ timeoutMs: 0 })` instead of stopping the gate and engine and closing the journal themselves (`serve.ts:1902-1906`, `:1924-1929`, `:1946-1951`). The paths are a key load that fails, a journal that doesn't open, and evidence that doesn't start.
- **The generation drain** (`startDrain`, `serve.ts:1437-1455`) keeps its own waits for calls and runs in flight. It then awaits `destroy({ timeoutMs: 0 })`. A superseded copy has already given up every duty, the drain's included, so it has no final drain to send and no duty stop to wait for.
- **Callers that ignore the promise** behave as before. The difference is that the steps now run in order within the bound. A process that exits right after `destroy()` loses the later steps, as it loses the journal's close today.

### 5.2 B: tool pins **[PUBLIC, STABLE]** (20-12)

**CLI:**

```
mcpack manifest pins --upstream <id> [--env NAME]... [--timeout-ms N] [--json] -- <command> [args...]
mcpack manifest pins --tools <file> --upstream <local|wrap|id> [--json]
```

- **The first form** starts `<command>` as proxy mode starts an upstream (`PATH` plus each `--env` variable, D-18-30). It lists the command's tools through every page of `tools/list`, prints the manifest's `tools` array, and stops the command.
- **The second form** reads a JSON array of tools in their `tools/list` wire form: `{ name, description?, inputSchema? }`, other members ignored. It covers build mode (`local`) and wrap mode (`wrap`).
- **Output.**
  - Plain: a JSON array sorted by name, one entry per line, ready to paste into `tools`.
  - `--json`: `{ "upstream": "<id>", "tools": [...] }`.
- **Exit codes,** as in 19-FORMAT-DRAFT §9:

  | Code | Meaning |
  |---|---|
  | 0 | Printed |
  | 2 | Usage error |
  | 3 | Something can't be pinned: a schema that isn't JSON, a duplicate or invalid name, a `--tools` file that isn't JSON or isn't an array, or an upstream that answered `tools/list` with a JSON-RPC error or a malformed list |
  | 4 | The command couldn't start or didn't answer within `--timeout-ms` (default 30,000), or the `--tools` file couldn't be read |

**Code helper** (main entry):

```ts
export interface ManifestToolEntry { readonly name: string; readonly upstream: string; readonly inputSchema: Digest; readonly description: Digest }
export function manifestToolPins(
  tools: readonly { readonly name: string; readonly description?: string; readonly inputSchema?: unknown }[],
  upstream: string,
): readonly ManifestToolEntry[];   // sorted by name
```

- **Input.** It takes `(await client.listTools()).tools` as it comes: the SDK's `Tool` type fits, and other members are ignored. The schemas are the JSON Schema the server declares on the wire, not zod definitions.
  - For wrap mode: the wrapped server's list, gathered over every page (`nextCursor`).
  - For build mode: each configured tool's `inputSchema`.
- **Validation.** It throws `MCPack: …`, naming the tool by its index, when:
  - a name isn't a non-empty string of at most 128 bytes (`toolNameBytes`) without a lone surrogate;
  - a name is an `Object.prototype` member name, or one of `RESERVED_TOOLS` (`search_tools`, `declare_intent`, `call_tool`; `src/contracts.ts:93`);
  - a name appears twice;
  - a description isn't a string;
  - a schema isn't JSON or can't be canonicalised (a lone surrogate);
  - `upstream` isn't `local`, `wrap` or a valid upstream ID.
- **Output.** It is the same computation as `manifestToolEntry` (`src/manifest/manifest.ts:523-536`), with the schema before MCPack adds `plan_handle`. Every entry it returns is one a deployment can start with:
  - `loadManifest` accepts it;
  - startup doesn't refuse its name. `loadManifest` alone accepts both refused kinds of name, but startup refuses the standard surface's names (`assertNoReservedToolNames`, `src/gate.ts:136-144`), and a rulebook can't name a tool after an `Object.prototype` member (`src/rulebook/validate.ts:101-109`).

### 5.3 C: `mcpack keys init` **[PUBLIC, STABLE]** (20-12)

```
mcpack keys init <file> [--json]
```

- **Writes** a key file with the five purposes (`request`, `requestState`, `content`, `webhook`, `principal`).
  - Each purpose holds `{ "active": { "id": "<r1|s1|c1|w1|p1>", "key": "<32 random bytes, base64url>" }, "retired": [] }`.
  - The file is the shape `fileKeyProvider` reads (19-FORMAT-DRAFT §4).
- **Creates the file safely.**
  - It uses an exclusive create (`O_CREAT | O_EXCL`) with mode 0600, then `fchmod` to 0600, so the mode holds under any umask. It never overwrites.
  - The parent directory must exist.
  - It syncs the file and the directory.
- **Prints key IDs only, never a key:**
  - plain: `wrote <file> (mode 600): request r1, requestState s1, content c1, webhook w1, principal p1`;
  - `--json`: `{ "file": "<file>", "keyIds": { "request": "r1", … } }`.
- **Exit codes** (`MCPACK_EXIT`, `src/journal/tool.ts:98`):

  | Code | Meaning |
  |---|---|
  | 0 | Written |
  | 1 | Refused: the file exists, or Windows. It is POSIX only, like `fileKeyProvider`, and `mcpack-approve` exits 1 on Windows too (`src/approver/cli.ts:346-348`) |
  | 2 | Usage error |
  | 4 | I/O or permission error |

### 5.4 E: `readFileSinkRecords` **[PUBLIC, STABLE]** (20-12)

```ts
export function readFileSinkRecords(dir: string, options?: { readonly afterEvidenceSeq?: number }): Promise<readonly unknown[]>;
```

- **Reads** every `evidence-<16 digits>.jsonl` in `dir`, in name order, one parsed record per line, as written.
- **Returns `unknown[]`.** It doesn't check record shapes; `verifyEvidenceChain`, which takes `Iterable<unknown>` (`src/evidence/verify.ts:115`), does.
- **Torn tails.** It drops only a torn last line: the newest file's final line, when it has no `\n`.
- **Bad lines.** It rejects on any other line that isn't a JSON object, naming the file and line number, never the line's contents.
- **Directories.**
  - A missing `dir` rejects.
  - A directory with no evidence files gives `[]`.
- **`afterEvidenceSeq`** must be a whole number from 0, else it rejects with `MCPack: …`.
  - It drops records whose `evidenceSeq` is a number at or below it.
  - A record without a numeric `evidenceSeq` is kept, so `verifyEvidenceChain` reports it rather than it vanishing.
- **Memory.** It reads the whole directory into memory, and v1 says so.

### 5.5 G: `createApproverClient({ journal })` **[PUBLIC, STABLE]** (20-11)

```ts
interface ApproverClientOptions {
  readonly socketPath?: string;
  readonly url?: string | URL;
  /** NEW: the deployment's journal.dir, an absolute path; the client finds the approver socket as `mcpack-approve --journal` does. */
  readonly journal?: string;
  readonly token: string | (() => string | Promise<string>);
  readonly timeoutMs?: number;
}
```

- **Exactly one** of `socketPath`, `url` and `journal`. `journal` must be an absolute path; otherwise construction throws `MCPack: …`. POSIX only.
- **Construction stays synchronous** (D-20-23 (7)).
- **Finding the socket**, before each request until it is found, by the 19-FORMAT-DRAFT §6.4 rule (`journalSocketFor`, `src/approver/cli.ts:445-464`):
  - `<journal>/approver/approver.sock`, when that path is at most 103 bytes, with no read;
  - otherwise the socket the listener duty's record names, read from the journal.
- **Why the long path isn't computed.** It is `<tmpdir>/mcpack-<uid>/<deployment.id>.sock` under the *listener's* temporary directory and user (`src/approver/listener.ts:156-164`), which the client's own environment may not match. A listener may also be given its own `socketPath`. Only the journal records which it used.
- **The cost.** The lookup reads and verifies the journal, which can be up to the 100 MiB compaction size, and it counts against the request's `timeoutMs`. Once found, the path is kept, so a client pays it once. All copies of a deployment use the same path.
- **A missing socket gives one error code: `network`,** with the fixed message `MCPack: no approver listener is listening at this socket yet; no token was sent.` Nothing is sent.
  - This covers a path that doesn't exist yet and a journal that names no socket.
  - It holds in every mode. Today `checkSocket` reports a missing socket as `unsafe_socket` (`src/approver/client.ts:271-282`).
  - Every other unsafe case stays `unsafe_socket`: a symlink, another user's socket, a group- or world-accessible directory.
- **Before each request,** the socket is checked as today: this user's socket, not a symlink, in a mode-700 directory of this user.

### 5.6 H: `listener.whenActive(signal?)` **[PUBLIC, STABLE]** (20-11)

```ts
interface MCPackApproverListener {
  /** Resolves once `active` is true. Rejects when the listener closes first, or when `signal` aborts first. */
  whenActive(signal?: AbortSignal): Promise<void>;
}
```

- **What it waits for:** `active === true`.
  - With a journal, that means this copy holds the listener duty and its socket is bound (`src/approver/listener.ts:817-819`). A standby copy may never get there.
  - Without a journal, the listener is active until closed (`listener.ts:588-592`).
- **Already active:** it resolves at once.
- **After a duty loss.** A resolved promise stays resolved. A new call after the copy lost the duty waits again.
- **Rejections.**
  - `close()`, including through `destroy()`, rejects pending and later calls with `Error('MCPack: the approver listener closed before this copy listened.')`.
  - An aborted `signal` rejects with the signal's `reason`.
- **Precedence.**
  - At the call, a closed listener rejects with the close error, before an already-aborted signal is looked at.
  - After the call, whichever happens first decides.
- **Cleanup.** The abort listener is removed when the promise settles.

---

## 6. Ingress refusal texts (D-20-17; carry 25) (20-06)

### 6.1 The texts

**Marks:**
- **[PUBLIC, STABLE]:** the JSON-RPC `code`, the HTTP status, the `id` echo rule (§6.2), and the ` (decision dec_…)` suffix's format.
- **[DOCUMENTED]:** the prose. Clients must not parse it.

The suffix is the tool refusals' format (`src/pipeline/refusals.ts:71`). Codes and statuses are unchanged (`src/transport/ingress.ts:45-84`, `http-edge.ts:155-159`, `:184-215`).

| Class | Code, HTTP | New `message` (prose [DOCUMENTED]) | `id` | Decision ID |
|---|---|---|---|---|
| Raw scan `duplicate_key` (today "Invalid Request") | −32600, 400 | `Invalid Request: an object in the message repeats a member name.` | §6.2 | Yes |
| Raw scan `forbidden_key` | −32600, 400 | `Invalid Request: the message uses a member name that is not allowed (__proto__, constructor or prototype).` | §6.2 | Yes |
| Raw scan `too_deep` | −32600, 400 | `Invalid Request: the message is nested too deeply.` | §6.2 | Yes |
| Raw scan `lone_surrogate` | −32600, 400 | `Invalid Request: a string in the message has an unpaired UTF-16 surrogate escape.` | §6.2 | Yes |
| The deployment's scan hook (`'hook'`) | −32600, 400 | `Invalid Request: the server's message check refused this message.` | §6.2 | Yes |
| Valid JSON, not a JSON-RPC message (today "Invalid Request") | −32600, 400 | `Invalid Request: the message is not a JSON-RPC 2.0 message.` | §6.2 | No |
| An empty HTTP body (`http-edge.ts:559`; today "Invalid Request") | −32600, 400 | `Invalid Request: the request body is empty.` | Never (`null`) | No |
| An HTTP body that couldn't be read (fetch face, `http-edge.ts:706`; today "Invalid Request") | −32600, 400 | `Invalid Request: the request body could not be read.` | Never | No |
| Not UTF-8 or not JSON ("Parse error") | −32700, 400 | `Parse error: the message is not valid JSON in UTF-8.` | Never | No |
| Over the byte limit ("Message too large") | −32600, 413 (stdio: one line as it crosses the limit) | `Message too large: the message is over this server's size limit.` | Never | No |
| A JSON array ("Batch requests are not supported") | −32600, 400 | `Batch requests are not supported: send one JSON-RPC message at a time.` | Never | No |
| Refused `Host` or `Origin` ("Forbidden") | −32600, 403 | `Forbidden: this request's Host or Origin is not allowed.` | Never | No |

**Where "not JSON-RPC" is checked:**
- On stdio, the SDK's `parseJSONRPCMessage` refuses the message (`src/transport/stdio.ts:240-245`). That includes JSON that isn't an object, such as a number or a string.
- On HTTP, MCPack itself refuses only JSON that isn't an object (`http-edge.ts:571`). An object that isn't JSON-RPC goes to the SDK, which answers with its own text. 20-06 adds the same `parseJSONRPCMessage` check to the HTTP edge's `checkBody`, so the row holds on both transports.

**Unchanged:**
- **Node-face read failures.** An HTTP body read that fails or is aborted on the Node face still closes the connection with no answer (`http-edge.ts:626-628`).
- **Empty stdio lines** are still ignored (`stdio.ts:224`).
- **These answers stay as they are:**

  | Answer | Text |
  |---|---|
  | 401 | The `WWW-Authenticate: Bearer error="invalid_token"` challenge with the description `The access token is invalid.` (`http-edge.ts:162`, `:505-515`) |
  | 404 | −32000 `Not found` |
  | 405 | −32000 `Method not allowed`, with `Allow: POST` |
  | 415 | −32000 `Unsupported Media Type: Content-Type must be application/json` |
  | 500 | −32603 `Internal error` (`http-edge.ts:155-159`) |

**Rules:**
- **No numbers or input.** No text names a limit, the nesting depth, the byte limit or the hook's reason. Apart from the echoed `id`, no text holds any byte of the input. The three reserved member names are fixed text.
- **The body is built per refusal.** The members come in this order: `{"jsonrpc":"2.0","id":<id or null>,"error":{"code":<code>,"message":"<text> (decision dec_…)"}}`. There is no `error.data` member.

**How the decision ID reaches both transports.**
- `gate.scanRefused(principal, reason)` returns `Promise<string>`: the decision ID it used (`gate.ts:1314-1318`, today `Promise<void>`).
  - It is always a fresh ID, also when nothing is recorded (no evidence, or no usable principal).
  - With evidence and a usable principal, the `denied` record (rule `raw_scan.<reason>`) is written with that ID before the answer, as today.
- **stdio.** `onScanRefused(reason)` returns `string | Promise<string>`. The transport writes the answer after it settles (`stdio.ts:270-280`).
- **HTTP.** `recordScanRefusal` returns the decision ID the same way, before `writeAnswer` (`http-edge.ts:577-583`, `:631-634`).
- **When the callback fails.** If it is absent, throws or rejects, the transport makes its own fresh decision ID (`dec_` plus 16 random bytes in base64url, as `newDecisionId()` does). It reports the error as today, and answers.

### 6.2 The `id` echo

The `id` is read from the raw bytes by a top-level-only pass, never by parsing the refused message. The raw scan runs before the UTF-8 decode (`stdio.ts:229-232`, `http-edge.ts:559-563`), so the bytes may be malformed after the point the scan refused.

**The pass.** One linear pass with no recursion. Nested values are skipped with a depth counter. It is bounded by the message size, which is already within the byte limit. It runs once, only on a refusal in the rows marked §6.2.

**The grammar the pass accepts.** Anything else gives `"id": null`.

```
message   = *ws "{" *ws [ member *( *ws "," *ws member ) ] *ws "}" *ws EOF
member    = key *ws ":" *ws value
key       = DQUOTE *key-char DQUOTE            ; raw bytes; a key containing "\" (any escape) → null
key-char  = any byte except DQUOTE and "\"
value     = string / nested / token
string    = DQUOTE *( "\" any-byte / any byte except DQUOTE and "\" ) DQUOTE
nested    = "{" … "}" / "[" … "]"             ; skipped by depth, strings honoured; must close
token     = 1*( ALPHA / DIGIT / "+" / "-" / "." )
ws        = %x20 / %x09 / %x0A / %x0D
```

**Rules on top of the grammar:**
1. **No escapes in keys.** Any top-level key containing `\` gives `null`, whatever it decodes to.
2. **Value ends.** After each value, only whitespace and then `,` or `}` may follow. A `}` right after a `,` (a trailing comma) gives `null`.
3. **Complete input.** The pass must reach the top-level object's closing `}`, followed only by whitespace to the end. Any top-level syntax error, an unclosed string or nested value, or an early end gives `null`.
4. **Requests only.** The top level must have exactly one `method` member, whose value is a string, and no `result` or `error` member. JSON-RPC IDs are per sender. Echoing the `id` of a client's response to a server request would fail the client's own pending request with the same `id`.
5. **Exactly one `id` member.**
6. **The `id` value**, matched on its raw bytes:
   - a number matching `0|-?[1-9][0-9]{0,14}` (a safe integer; `-0`, fractions and exponents excluded);
   - or a string `"…"` of 1–128 bytes, each 0x20–0x7E except `"` and `\`.
7. **Exact echo.** The `id` in the answer is exactly the matched bytes.

**Bracket types aren't matched.** The pass skips nested values by depth alone, so `{` may close with `]` (vector 32). That is harmless: the message was already refused, and the `id` echoed is the top-level one the sender wrote.

**Test vectors** (20-06's IG tests; 20-06 also fuzzes the pass against `scanRawJson`). In every row the message was refused, by the raw scan unless noted:

| # | Raw message | `id` in the answer |
|---|---|---|
| 1 | `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"a":1,"a":2}}` | `7` |
| 2 | `{"jsonrpc":"2.0","id":"req-12","method":"x","params":{"__proto__":1}}` | `"req-12"` |
| 3 | `{"id":0,"method":"x","p":{"a":1,"a":1}}` | `0` |
| 4 | `{"id":123456789012345,"method":"x","p":{"a":1,"a":1}}` (15 digits) | `123456789012345` |
| 5 | ` ⏎ {"method":"x" , "id" : "abc","p":[{"a":1,"a":2}]} ⏎ ` (whitespace around, newlines included; as one message, only over HTTP, since stdio splits messages at newlines) | `"abc"` |
| 6 | `{"a":"\\","id":1,"method":"x","p":{"__proto__":1}}` (an escaped backslash in a value) | `1` |
| 7 | `{"id":1,"id":2,"method":"x"}` (two `id` members) | `null` |
| 8 | `{"id":1,"\u0069d":2,"method":"x"}` (an escaped key that decodes to `id`) | `null` |
| 9 | `{"jsonrpc":"2.0","id":5,"result":{"a":1,"a":2}}` (a response) | `null` |
| 10 | `{"id":5,"method":"x","error":{"code":1,"code":2}}` (has `error`) | `null` |
| 11 | `{"id":5,"params":{"a":1,"a":2}}` (no `method`) | `null` |
| 12 | `{"id":5,"method":3,"p":{"a":1,"a":2}}` (`method` not a string) | `null` |
| 13 | `{"id":-0,"method":"x","p":{"a":1,"a":2}}` | `null` |
| 14 | `{"id":1.5,"method":"x","p":{"a":1,"a":2}}` | `null` |
| 15 | `{"id":1e3,"method":"x","p":{"a":1,"a":2}}` | `null` |
| 16 | `{"id":12abc,"method":"x","__proto__":1}` (a bad token) | `null` |
| 17 | `{"id":1234567890123456,"method":"x","p":{"a":1,"a":2}}` (16 digits) | `null` |
| 18 | `{"id":"a\"b","method":"x","p":{"a":1,"a":2}}` (an escape in the `id`) | `null` |
| 19 | `{"id":"<129 × a>","method":"x","p":{"a":1,"a":2}}` | `null` |
| 20 | `{"id":"ü","method":"x","p":{"a":1,"a":2}}` (non-ASCII) | `null` |
| 21 | `{"id":null,"method":"x","p":{"a":1,"a":2}}` | `null` |
| 22 | `{"id":{"x":1},"method":"x","p":{"a":1,"a":2}}` | `null` |
| 23 | `{"a":"id","b":1,"method":"x","p":{"a":1,"a":2}}` (`id` only as a value) | `null` |
| 24 | `{"id":3,"method":"x","p":{"a":1,"a":2}` (no closing `}`) | `null` |
| 25 | `{"id":3,"method":"x","p":{"a":1,"a":2},"q":"ab` (refused for the duplicate key, then ends inside a string) | `null` |
| 26 | `{"id":3,"method":"x","p":{"a":1,"a":2}} x` (trailing bytes) | `null` |
| 27 | `{"id":3,"method":"x","p":{"a":1,"a":2},}` (a trailing comma) | `null` |
| 28 | `{"id":3,"method":"x","p":{"a":1,"a":2},"q":"<byte 0xFF>"}` (invalid UTF-8 inside a string) | `3` |
| 29 | `{"id":4,"method":"x"}` refused by the scan hook | `4` |
| 30 | `{"id":4}` (valid JSON, not JSON-RPC: no `method`) | `null` |
| 31 | `{"id":1,"method":"x","method":2}` (two `method` members) | `null` |
| 32 | `{"id":1,"method":"x","p":{"a":1,"a":2]}` (a `{` closed by `]`) | `1` |

Why vector 25 needs a refusal first: the raw scan treats an unterminated string as fine and leaves it to the parser (`src/transport/raw-scan.ts:148`), so `{"id":3,"method":"x","p":"ab` alone is answered `Parse error`, with no `id` pass. Vectors 31 and 32 are refused for their duplicate keys.

---

## 7. Identity limits (Q4g) **[PUBLIC, STABLE]** (20-07)

```ts
// PERSISTED_LIMITS (src/contracts.ts:102) gains:
principalScopes: 128,          // scopes per principal
scopeBytes: 256,               // UTF-8 bytes per scope
principalScopesBytes: 4096,    // UTF-8 bytes of JSON.stringify(scopes): the stored size, brackets, quotes, commas and escapes included
issuerBytes: 2048,             // UTF-8 bytes of issuer (a configured URL)
tenantBytes: 289,              // UTF-8 bytes of tenant: a 32-byte namespace, "/" and a 256-byte label (TENANT_BYTES, src/identity/static.ts:153)
principalKeyBytes: 2048,       // UTF-8 bytes of quotaKey, and of userKey
principalClaims: 64,           // keys in claims
claimNameBytes: 256,           // UTF-8 bytes per claims key
```

The last five are the limits the CTO set in the second review round for principals from outside. This draft puts them in `PERSISTED_LIMITS`, so a resolver's author can read them. Claim values keep `subjectBytes` (256).

**What the scope limits do.** The values stand as the board decided. They bound the stored size of a principal's scopes. They don't guarantee that a call can be held:
- `heldRequestBytes` (8 KiB) caps only the canonical `{ tool, args }` (`src/holds/admit.ts:393-396`).
- The sealed `StoredRequest` holds the principal, the tool, the arguments, salts, digests, the idempotency key and the plan handle. It is checked after sealing against `recordBytes` (16 KiB) (`admit.ts:521-526`). Sealing is AES-GCM output in base64url, so it grows by about a third.
- A call with arguments near 8 KiB and a large principal is therefore still denied `record_too_large`. That fails closed: it is refused at admission, never written in part.
- 20-07 adds a worst-case test: 8 KiB of arguments with the largest principal the limits allow is either held or denied `record_too_large` at admission, and nothing fails later at the writer.

**Principals made by MCPack.** Its token mapping (`src/identity/principal.ts:75-112`) already bounds the subject, client ID and claim values to 256 bytes, the delegation chain to 8 hops, and freezes its arrays. 20-07 adds the scope limits there, after the lone-surrogate check (`principal.ts:84`).

MCPack's own principals must also pass the check on principals from outside (below), because a sealed principal is checked again when its held call runs (§8.1). So 20-07 holds them to every limit:
- **The token mapping** refuses a token whose principal would be over one, as for the scope limits (401, the operator line below).
- **The static principal's startup check** refuses one, as a startup error. That check covers `identity.static` and `config.developerApprover.principal` (below).
- **What can still go over.** Within today's limits, only a few values can:
  - `quotaKey` and `userKey` are JSON, which escapes a control character to six bytes;
  - an issuer URL has no length limit in configuration (`checkUrl`, `src/identity/config.ts:339-350`). The CTO chose to raise the issuer limit to 2,048 bytes rather than add a configuration limit, so an issuer URL over it has every token refused.
- **The claims allowlist.** `identity.issuers[].claims` has no count or length limit today (`config.ts:522-530`). 20-07 makes more than 64 names, or a name over 256 bytes or with a lone surrogate, a startup error, since every token carrying them would otherwise be refused.

**Principals from outside.** These come from:
- a custom `identity.resolver` (`src/identity/resolver.ts:106-108`);
- a principal handed to `createGate` directly;
- `handle.approvals` (approvers and operators, `src/approvals/queue.ts:591`, `:711`, `:724`; `dead-letter.ts:521`, `:530`, `:725`);
- the approver endpoint (`src/approver/listener.ts:474-475`).

MCPack handles each one the same way:
1. **Deep-copy** the principal's own fields; unknown fields are dropped.
2. **Check the copy** against every identity limit:
   - `kind` is `verified` or `static`;
   - `issuer` is non-empty and at most `issuerBytes` (2,048 bytes);
   - `subject` is non-empty and at most `subjectBytes` (256);
   - `tenant`, when present, is at most `tenantBytes` (289), the longest canonical tenant MCPack makes (`principal.ts:199-204`, `static.ts:153`);
   - `clientId`, when present, is at most 256 bytes;
   - `quotaKey` and `userKey` are non-empty and at most `principalKeyBytes` (2,048);
   - `scopes` holds own string elements, with no holes, and meets the three scope limits;
   - `delegation` holds at most `delegationHops` (8) hop objects `{ subject, issuer? }`, own elements with no holes. Each `subject`, and `issuer` when present, is a non-empty string of at most 256 bytes;
   - `claims`, when present, has at most `principalClaims` (64) keys of at most `claimNameBytes` (256) each. Values are strings of at most 256 bytes, finite numbers or booleans: canonical JSON can't hold `NaN` or `Infinity` (the token mapping already checks, `principal.ts:268`);
   - `tokenExpiresAt`, when present, is a finite number;
   - no string anywhere has a lone surrogate.
3. **Deep-freeze the copy** and use only the copy.

**The cache.** MCPack caches only principals it made itself: its token mapping's, the static principal and its checked copies, in a `WeakSet`. Any other object is checked and copied each time it enters. A shallow-frozen object with a mutable `scopes` array therefore can't pass once and change afterwards. Today `isUsablePrincipal` checks only a top-level freeze and that two fields are arrays (`resolver.ts:222-231`).

**Refusal.** A principal over a limit is refused, never cut down:

| Where | What happens |
|---|---|
| The MCP endpoint over HTTP | Today's 401 `invalid_token`, with the one fixed text "The access token is invalid." (`resolver.ts:152`). Nothing on the wire names the limit |
| The approver endpoint | Its 401 `invalid_token` (`src/approver/routes.ts:121`). B-20-4 therefore also reaches approvers |
| `handle.approvals` | As an unusable principal today: `list` and `deadLetters` return nothing, `get` and `deadLetter` return undefined, and `decide` and `act` are refused |
| `createGate` | As an unusable principal today: the call is refused (`gate.ts:1136`, `:1152`) |
| stdio | It never calls a resolver. It serves the static principal from configuration (`serve.ts:676-678`), which has no scopes. Its strings are already bounded at startup by `validateStaticConfig` (`serve.ts:668`; `src/identity/static.ts:218-239`): issuer, subject and clientId at most 256 bytes, a canonical tenant of at most 289 bytes, userKey at most 1,024 bytes, no lone surrogate. `config.developerApprover.principal` already goes through the same check (`serve.ts:1132-1142`). 20-07 adds only the derived `quotaKey` limit to it, as a startup error |

**Operator lines [DOCUMENTED]**, each at most once per process per source:

```
MCPack: a token from issuer "<issuer>" was refused: its principal is over MCPack's identity limits (PERSISTED_LIMITS; most often more than 128 scopes, a scope over 256 bytes, or more than 4,096 bytes of scopes as JSON). Check what this issuer puts in access tokens for this server's audiences (the MCP endpoint and the approver endpoint).
MCPack: <the identity resolver | a caller of handle.approvals | a caller of createGate> gave a principal over MCPack's identity limits; it was refused.
```

The issuer comes from the configured trusted issuers, not from caller text, and it is display-escaped. 20-07 tests that each line is printed once, including at the approver endpoint.

### 7.1 The webhook verifier's replay memory (carry 7, also 20-07) **[PUBLIC, STABLE]**

**Today** `verifyHoldWebhook` works in this order (`src/events/verify.ts:136-190`):
1. It reads the headers, then finds the key.
2. It checks the signature.
3. It checks staleness against the receiver's clock now (`:162`).
4. It parses the body.
5. It removes `seen` entries past their time (`:175`).
6. It refuses a replayed signature (`:176`), then skips event IDs it has seen.

The weakness: once an entry has been removed, a receiver clock that steps back can accept a replay of that delivery inside the tolerance window.

**From 20-07, the removal floor.**
- The verifier keeps one number per `seen` map: the highest `until` of any entry it has removed. It is kept in a `WeakMap` inside MCPack, keyed by the caller's map.
- After step 5, a delivery whose own `until`, `(timestamp + toleranceSeconds) × 1000`, is at or below that floor is refused as `stale`. These are exactly the deliveries whose memory may already be gone.
- Entries are still removed on the receiver's clock now.

**Why this rule.**
- Only a delivery that passed the signature and staleness checks reaches step 5, so an unsigned request can't move the floor.
- In steady state, the floor stays below now minus the tolerance, so nothing extra is refused.
- After a step back, only possible replays are refused.
- A forward clock jump refuses no newer good delivery. The sender's gate clock never goes back, so a new delivery's `until` is above every removed one.

**No signature change.** Nothing new appears in `seen`. A new map starts with no history, as today.

**Pruning by the receiver.** A receiver may delete event-ID entries from `seen` itself, as today's advice says for a delivery it failed to process (`verify.ts:58-65`). It must never delete signature entries, for example with a size cap. The floor learns only of entries the verifier removed. A replay of a delivery whose signature entry the receiver deleted would pass inside the tolerance window. v1 states this rule.

---

## 8. The rest of Q4

### 8.1 4b: `budgetKey` is renamed `quotaKey` **[PUBLIC, STABLE]** (20-14)

```ts
interface Principal {
  /** Stable across token refresh: issuer, tenant, subject, clientId. Plans and quotas key on this. */
  readonly quotaKey: string;      // was budgetKey (src/contracts.ts:30)
}
```

- **Same value.** It is `JSON.stringify([issuer, tenant, subject, clientId])` (`principal.ts:108`, `static.ts:42`). No stored digest, pseudonym (`principalKey`), MAC (`src/crypto/request-state.ts:28-29`) or state key changes.
- **Read fallback.** A sealed request in an existing journal names `budgetKey`. Each reader takes a principal with `budgetKey` and no `quotaKey` as `quotaKey`. Writers write `quotaKey` only. The readers:
  - `openStoredRequest` (`src/approvals/run.ts:232-250`), used by the run on approval (`run.ts:526`), the dead letter's re-dispatch and views (`dead-letter.ts:446`) and `HoldView` (`hold-view.ts:243`);
  - `openPlanRequest` (`src/approver/hold-view.ts:320-334`), for plan holds (`PlanHoldRequest`, written at `src/plans/plan-store.ts:814`);
  - `callerOf` (`src/journal/switch.ts:293`), for a principal-key switch. Today it tests `typeof stored.principal.budgetKey === 'string'` and would skip recomputing silently.
- **The check on read.** `openStoredRequest` and `openPlanRequest` then put the principal through §7's check: copy, check, deep-freeze. It comes from storage, not from MCPack's `WeakSet`. `callerOf` reads only the key, to recompute the pseudonym, and runs nothing, so it doesn't apply the check.
- **A sealed principal over the new limits.** A principal sealed before 20-07 can be over §7's limits: tokens weren't held to the scope limits then, and custom resolvers to none. Read back, it fails the check, and its request counts as unreadable. It fails closed:
  - approving the hold ends it with `hold.request_unreadable`, and nothing runs (`run.ts:526-528`);
  - a dead letter's re-dispatch records the same refusal and runs nothing. The dead letter stays for an operator to settle (`dead-letter.ts:834-840`);
  - `HoldView` and `DeadLetterView` show the hold without its request, as for any request that doesn't open (`hold-view.ts:243-244`, `dead-letter.ts:477`);
  - a plan hold's request reads as missing, as one that doesn't open does today (`hold-view.ts:320-334`).
- **20-14's test.** A journal from `main` before the rename, with a held call and a plan hold, restarts and runs the call; a principal-key switch then recomputes both.
- **No fallback for custom resolvers.** A resolver that returns `budgetKey` is refused like any malformed principal. That is acceptable on unreleased `main` and is listed in Appendix B.
- **The 30 references in `src/` and the one in the CHANGELOG** are renamed. "Budget" stays only where it means a latency budget (`fsyncBudgetCeilingMs`, `metrics().journal.fsyncProbe.budgetMs`).

### 8.2 4a: `StateStore` stays **[INTERNAL]**

`StateStore`, `CommitBatch`, `Versioned`, `RecoveryReport`, the file store and the lock module stay unexported, as in 19-FORMAT-DRAFT §10. v1 says so, and that the storage contract is published with cluster mode.

### 8.3 4d: SHA-384 only

- **2.0 writes SHA-384 only** (`src/serve.ts:1483`). No configuration chooses another method.
- **Reading.** `HashAlg` keeps `'sha256' | 'sha384' | 'sha512'` for reading and verifying: `verifyEvidenceChain`, `mcpack journal verify` and a checkpoint store's digest (§2.3 rule 2) accept all three.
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
  - every rule ID core writes, with its phase or phases and its meaning. A rough count finds about 120 literals, plus templates such as `raw_scan.<reason>` and `hold.<outcome>`. The families are `raw_scan.*`, `args.*`, `target.*`, `plan.*`, `hold.*` (with `hold.after_uncertain`, `hold.after_settled_done` and `hold.after_settled_not_done`), `approval.*`, `dead_letter.*`, `engine.*`, `evidence.*`, `journal.*`, `gate.closing` and the rest;
  - the reserved prefixes and IDs (§2.1 rule 8);
  - every built-in fact name: `effect`, `measure`, `unit`, `cumulative`, `target`, `target.<path>`, `target.<n>`, `mixedScript`, `nonAscii` (`src/holds/admit.ts:141-184`).
- **Deployment text is outside it.** A rulebook's own rule IDs and a configured engine's rule IDs are deployment text. They appear as written, and they are not in the frozen list.
- **The test that pins it.** `test/evidence-vocabulary.test.ts` reads `src/` with the TypeScript compiler, as `test/guards.test.ts` does. It collects every rule-ID literal and template, and fails:
  - when the catalogue lacks one;
  - when an ID or fact name in the last release's frozen list is missing from the code or the catalogue. The list is `test/fixtures/evidence-vocabulary-2.0.0.json`, written once at the 2.0.0 release and never edited; each later release adds its own frozen list.
- **Before 2.0.0.** While the fixture doesn't exist, the test checks the code against the catalogue only. It also asserts that `package.json`'s version is below 2.0.0, so the release can't ship without the fixture.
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
- **After `destroy()`.** `metrics()` stays readable after `destroy()` resolves, with the last values (§5.1). The shutdown part of `recordsLost` is visible only then.
- **Compaction's write-lock hold** stays internal until incremental compaction is decided.

---

## 10. Appendix B: breaking changes on unreleased `main` in this draft

For Phase 22's migration guide. None affects 1.1.x users beyond what is already listed in the CHANGELOG's "Upgrade notes (2.0.0 in progress)".

| # | Change | Who notices | Plan |
|---|---|---|---|
| B-20-1 | `Principal.budgetKey` renamed `quotaKey` | Custom `identity.resolver`s and code reading the principal (`MCPackHandlerContext.principal`, engines) | 20-14 |
| B-20-2 | `MCPackHandle.destroy()` returns `Promise<void>` and takes `{ timeoutMs }`. After it is called, with or without a journal: every new tool call is refused, direct, through `call_tool`, or `declare_intent` (generic refusal, rule `gate.closing`); `handle.approvals` decisions and actions answer `journal_unavailable`; the approver listener closes; the listener, events, sweep and compaction duties start stopping at once. Runs on approval and dispatched calls are awaited first, up to half the bound, then the final drain runs (§5.1). A compaction in progress is awaited past the bound | Code with `no-floating-promises` linting; code that relied on the backend closing at once; code that called the handle after `destroy()` | 20-11 |
| B-20-3 | Ingress refusal `message` texts change. The HTTP edge refuses non-JSON-RPC objects itself (they used to reach the SDK's own answer). Scan, hook and not-JSON-RPC refusals may echo the request's `id` (requests only). Scan and hook refusals carry a decision ID. Empty and unreadable HTTP bodies get their own texts | Clients matching on the exact texts `Invalid Request`, `Parse error`, `Message too large`, `Batch requests are not supported`, `Forbidden`, or on the SDK's answer to a non-JSON-RPC HTTP body | 20-06 |
| B-20-4 | Principals over 128 scopes, 256 bytes a scope or 4,096 bytes of scopes as JSON are refused. That covers tokens at the MCP and approver endpoints, custom resolvers, `handle.approvals` and `createGate`. Principals from outside are also held to the other identity limits (§7: issuer 2,048 bytes, tenant 289, `quotaKey` and `userKey` 2,048, 64 claims of 256-byte names, finite claim numbers), deep-copied (unknown fields dropped) and frozen. MCPack's own principals are held to the same limits: a token over one is refused, and a static principal over one (`identity.static` or `config.developerApprover.principal`) is a startup error. A claims allowlist of more than 64 names, or a name over 256 bytes, is a startup error. A held call sealed before 20-07 under a principal over the limits ends `hold.request_unreadable` when approved (§8.1) | Deployments whose issuer puts many scopes in tokens; custom resolvers returning long values, extra fields or mutable principals; identity values heavy with control characters; claims allowlists over 64 names; holds pending across the upgrade | 20-07 |
| B-20-5 | A run on approval's `approval` record comes before its `authorized` record; a re-dispatch's `dead_letter` comes before `authorized` | Evidence readers that assumed the old order | 20-08 |
| B-20-6 | A tool error for an `uncertain` execution adds an `uncertain` record (`hold.after_uncertain`). It no longer raises a second `hold.uncertain` event or resets the dead letter's retention. `errorClass` is still updated, and the sealed result too, but only for the hold's latest execution and before the dead letter expires | Hold-event consumers that counted two events | 20-08 |
| B-20-7 | `fileEvidenceSink`'s checkpoint store rejects a malformed checkpoint or one for another deployment (it used to answer by the chain rule alone). `checkpointProblem`'s three messages that quote input become fixed texts | Only misuse, since MCPack never sends these; operators matching the old startup message | 20-09 |
| B-20-8 | `verifyHoldWebhook` refuses as `stale` a delivery whose `until` is at or below the highest `until` it has removed from that `seen` map (§7.1; carry 7) | Receivers whose clock steps back past removed entries: they refuse only possible replays | 20-07 |
| B-20-9 | ADR-004 v0's `Hold`, `Plan`, `PlanStatus`, `ApprovalGrant` become [INTERNAL] (none was exported) | Nobody in code; adapter authors reading v0 | 20-15 |
| B-20-10 | v0's "may still choose SHA-256" withdrawn for 2.0 | Nobody in code (it was never configurable) | 20-15 |
| B-20-11 | A configured engine's output is `engine.error` when: a rule ID uses a reserved prefix (including `call_tool`, `watch` and `response`) or ID, or equals a bare prefix; any ID, score key, `detail` or `hold.reason` has a lone surrogate; `detail` is over 1,024 bytes or `hold.reason` over 256; `hold.approverRole` isn't a role in `config.roles`; or `hold` isn't an object (it used to be coerced) (§2.1) | Engines using core-looking rule IDs, long details, or approver roles outside `config.roles` | 20-05, 20-14 |
| B-20-12 | A tool result for an execution an operator settled is handled the same whether it arrived late or not; an on-time one used to be dropped. It is evidence only, except a success after `settled_not_done`, which completes the execution and is charged again. A failed result after `settled_done` no longer releases the charge the settlement kept (§4.3 (b)) | Evidence readers, hold-event consumers and quota reports | 20-08 |
| B-20-13 | `ApproverClientError` reports a socket that doesn't exist as `network`, not `unsafe_socket` (§5.5) | Approver tools that matched `unsafe_socket` to mean "not started yet" | 20-11 |

These are additive and not breaking:
- the `./conformance` export;
- `manifestToolPins` and `ManifestToolEntry`;
- `readFileSinkRecords`;
- `ApproverClientOptions.journal`;
- `listener.whenActive`;
- the two metrics fields;
- `mcpack manifest pins` and `mcpack keys init`;
- `PERSISTED_LIMITS`' eight new keys;
- `RESERVED_RULE_PREFIXES` and `RESERVED_RULE_IDS`;
- the rule IDs `hold.after_uncertain` and `gate.closing`.

---

## 11. Open items for the board

Settled since the first draft:
- engine truncation is kept, with one operator line (§2.1 rule 6);
- the `id` pass and its rules (§6.2);
- the decision ID only as a message suffix;
- the scope-limit operator line;
- the webhook verifier's removal floor (§7.1).

The open choices:

Both reviews of the second round support every recommendation below, with the changes this revision makes.

1. **`destroy()`'s default `timeoutMs` and its split.**
   - **Recommendation: 5,000 ms**, split as runs and dispatched calls until ½, the flush and the final drain until ⅞, and the checkpoint and sink close until the end (§5.1). Runs come first, because a run left `running` becomes a dead letter an operator must settle, while undrained evidence waits safely for the next drain holder.
   - With the defaults, the worst case is 7 s in build and wrap mode and 9 s in proxy mode, plus a compaction already in progress. Without one, both fit a 10-second stop grace.
   - 0 means no waiting for runs and no final drain.
2. **What `ok` needs.**
   - **Recommendation:**
     - `readBack` is a required parameter;
     - every hook a contract check needs must be given for `ok` to be true: `fault` for S3, X1 and X2, and `fault.tearNextAppend` for X4;
     - F3 and PF3 run only when their inputs (`mustNotAllow`, `mustNotAllowPlans`) are given. They test the author's own policy, not the contract, so a missing input is a `skip`, not a `notChecked` entry. Requiring them would only invite a token context.
   - The alternative is the first draft's: `ok` with a `notChecked` list. A sink that stores nothing could then report `ok`.
3. **Rulebook condition IDs and the reserved prefixes.**
   - **Recommendation:** make a rulebook condition ID under a reserved prefix a startup error too. A rulebook's `hold.approved` would confuse evidence exactly as an engine's would.
   - The check belongs at `readId`'s two call sites, both of them condition IDs (`src/rulebook/validate.ts:333`, `:665`). It changes rulebook validation, not the policy hash of any valid rulebook.
4. **Engine `detail` and `hold.reason`.**
   - **Recommendation:** cap them now, at 1,024 and 256 bytes with no lone surrogate. 2.0 drops both, so a cap costs nothing now and lets a later release store them.
   - The alternative is to forbid `detail` until it is stored.
5. **A missing approver socket.**
   - **Recommendation:** report it as `network` in every client mode, not only with `journal` (B-20-13). A socket that isn't there yet is not an unsafe one.
   - Other `lstat` errors, such as `EACCES`, stay `unsafe_socket` (`src/approver/client.ts:280-281`).

**For the board's attention** (decided, but a change to what was signed or answered):
- **The scope-limit rationale was wrong and is corrected** (§7). The limits (128, 256, 4,096) stand, but they bound stored size only. They don't guarantee a call can be held: arguments near 8 KiB with a large principal are still denied `record_too_large`, which fails closed.
- **5c goes beyond "evidence-only"** (Q5). A late tool error on an `uncertain` execution still updates the execution's `errorClass` and sealed result, so an operator settling the dead letter sees the tool's answer. There is still no event and no retention reset.
- **Results after an operator's settlement** are now recorded whether or not they arrived late (§4.3 (b)). An on-time one used to be dropped.
- **Identity limits beyond the scope limits** (§7). Q4g answered the scope limits only. Principals from outside are now also held to limits on issuer, tenant, `quotaKey`, `userKey` and claims, and MCPack's own principals to the same. So a claims allowlist over 64 names becomes a startup error, and a held call sealed before 20-07 under a principal over the limits is refused when approved (§8.1).

## 12. What the board signs in 20-01

1. **The adapter contracts** (§2): the behaviour rules, the reserved rule IDs, the `location` split, the fixed refusal texts and the closed `Checkpoint`.
2. **The conformance suite's API and checks** (§3), including what `ok` means.
3. **The evidence amendment** (§4.4), the late-result rules (§4.3) and the `toolError` shape (§4.2).
4. **The helpers' signatures, CLI usage and exit codes** (§5), including `destroy()`'s steps and bound.
5. **The ingress texts, the `id` grammar and its test vectors** (§6).
6. **The identity limits, the checks on principals from outside, and their operator lines,** and the webhook verifier's removal floor (§7, §7.1).
7. **§8.1–§8.6 and the metrics** (§9).
8. **Appendix B.**
9. **Open items 1–5,** and the four changes noted for the board's attention.

*Format: 20-01 records the sign-off by changing this file's status to SIGNED OFF with the date and any changes, as 19-02 did.*

---

## 13. Review response

Two independent reviewers, in two rounds (D-20-21):
- `G-` is the Gemini review, an isolated clone at `d25f2bc`.
- `C-` is the fresh-Claude review.

Verdicts:
- **Adopted:** the finding is taken as proposed.
- **Adopted with change:** the problem is fixed, by a different or partial means.
- **Rejected:** not taken.

Findings the CTO's instructions didn't name were checked in the code before being adopted; their reason cites where.

### 13.1 First round (the first draft)

| ID | Finding | Verdict | Reason | Where |
|---|---|---|---|---|
| G-B1 | §7.1's high-water mark can refuse good deliveries after a forward clock jump | Adopted | Replaced by the removal floor both reviews propose | §7.1 |
| G-B2 | `isUsablePrincipal` caching fails open on shallow-frozen principals; misses `handle.approvals` | Adopted with change | A deep copy, checked and deep-frozen at every entry, with a `WeakSet` of MCPack-made principals, rather than caching frozen inputs | §7 |
| G-B3 | `destroy()` step 1 doesn't refuse work; non-drain duties are held through the drain | Adopted | Closing flag, refusals, listener closed, four duties released at once | §5.1 step 1 |
| G-B4 | V2 lets a remote store write another deployment's chain | Adopted | V2 requires rejection for both locations | §3.4 |
| G-B5 | F1 can't see `allow` + `critical` after `runEngine`; `sanitise` coerces `hold` and skips lone surrogates | Adopted | F1 judges the raw output; the hold and surrogate checks are added | §2.1 rule 4, §3.4 |
| G-B6 | The `id` pass misses escaped duplicate keys; syntax underspecified; `-0` | Adopted with change | Any key with `\` gives `null`, which is stricter and simpler than its unescape-and-compare test; a grammar and 30 vectors | §6.2 |
| G-M1 | The shutdown bound is wrong; pacing, `durable: false` flush and clock records are missed | Adopted | One overall bound, a flush before the drain, no pacing, one checkpoint attempt, and the true worst case stated; startup and generation drain call it with 0 | §5.1 |
| G-M2 | Suite holes: mutation, `ctx.now`, unknown fields, S1 without read-back, fixed hash method, single-round C5/C6, leak in V1 | Adopted with change | D1 checks for changes; D5 is advisory rather than a D2 opt-out; O3; `readBack` required; C1 runs with `sha512` (verified: `checkpointDigest` uses the checkpoint's own method, `checkpoint.ts:202`); 32 rounds; V1 checks for sentinel values | §3.3, §3.4 |
| G-M3 | `checkpointProblem` quotes keys and values | Adopted | Fixed texts | §2.3 rule 5 |
| G-M4 | The HTTP edge doesn't refuse non-JSON-RPC objects; empty body unspecified | Adopted | `parseJSONRPCMessage` added on HTTP; an empty-body row | §6.1 |
| G-M5 | An on-time result after `copy_died` and an operator's settlement is dropped | Adopted | Handled the same, late or not | §4.3 (b) |
| G-M6 | Freeze hazards: literal types, public `drainTimings`, stable prose | Adopted | `number` and `string`, open unions, `drainTimings` removed, prose [DOCUMENTED] | §3.1–§3.3, §6.1 |
| G-M7 | `keys init` exits 2 on Windows; `mcpack-approve` exits 1 | Adopted | Exit 1, refused | §5.3 |
| G-m1 | `switch.ts:293` missing from the fallback | Adopted | Listed with the other readers | §8.1 |
| G-m2 | B2 required versus D-20-04's advisory latency | Adopted | The bound is required; the figures are advisory | §3.4 |
| G-m3 | Socket error codes differ by path length; the journal scan is unbounded | Adopted with change | Unified on `network`; `journal` must be absolute; the lookup counts against `timeoutMs`. The scan stays, because the path can't be computed (§5.5) | §5.5 |
| G-m4 | `readFileSinkRecords` edge cases | Adopted | Missing and empty directories, argument validation, records without a numeric `evidenceSeq` kept | §5.4 |
| G-m5 | `whenActive` ambiguity: active versus held, re-waiting, cleanup, precedence | Adopted | Tied to `active`; waits again after a loss; listener removed; precedence set | §5.6 |
| G-m6 | Six citations | Adopted | All six corrected: `file-sink.ts:322`, "as today", 19-FORMAT-DRAFT §9, the verifier's order, the truncation order, `:162` and `:152` | §2.1, §2.3, §5.1, §5.2, §7, §7.1 |
| G-n1 | Pins exit table omits `--tools` failures | Adopted | Added to exits 3 and 4 | §5.2 |
| G-n2 | `manifestToolPins` input validation | Adopted | Validation listed; output always loads | §5.2 |
| G-OI | Recommendations on open items 1–6, with conditions | Adopted | Every condition is met: B3, M1, B6, B1 | §11 |
| G-S1 | 20-05: an empty corpus passes vacuously | Adopted | `MCPack:` error | §3.3 |
| G-S2 | 20-09: how S2 aborts; `close()` in `finally`; opener reuse | Adopted | All three stated | §3.3 |
| G-S3 | 20-06: empty body; decision ID when the callback is absent or throws | Adopted | Row added; the transport makes its own ID | §6.1 |
| G-S4 | 20-11: an invalid `drainMs` under "never rejects" | Adopted | Now `timeoutMs`: the default is used and one line logged | §5.1 |
| G-S5 | 20-15: what the vocabulary test checks before the fixture | Adopted | Code against catalogue, plus a version assertion | §8.6 |
| C-M1 | `destroy()` step 1 isn't today's behaviour; the approver path stays open | Adopted | Flag, refusals and records, listener closed, duties released, runs awaited and their fate stated | §5.1 |
| C-M2 | The bound ignores the checkpoint close, the duty stops and the journal; drain mechanics | Adopted | Target fixed, no pacing, backoff capped, position committed before stop, one deadline, worst case | §5.1 |
| C-M3 | `ok` can be true for a sink that stores nothing; no unknown-field check; raw versus clamped | Adopted | `ok` needs every required check that applies; `readBack` required; O3; I1–I3 on the raw answer | §3.2–§3.4 |
| C-M4 | The `id` pass: cross-wired responses, escaped keys, token ends, malformed tails | Adopted | All four rules, plus exact echo | §6.2 |
| C-M6 | The 4,096-byte rationale is wrong; escaping not counted | Adopted | Rationale corrected, `JSON.stringify` measure, worst-case test. The RFC 6749 grammar alternative isn't needed | §7 |
| C-M7 | Resolver principals skip the other limits; the cache can be bypassed | Adopted | Deep copy, every limit, deep freeze, `WeakSet`; approver endpoint and stdio stated | §7 |
| C-M8 | One forward reading can refuse good deliveries | Adopted | Removal floor | §7.1 |
| C-m1 | Wrong citations | Adopted | Corrected: `:162`, `:322`, `:152`, §9's reference, `:233` | §2.1, §2.3, §5.2, §7 |
| C-m2 | Engine rule 1 imprecise; rule 8 wrong; `hold` unchecked; rule IDs not namespaced | Adopted | Rule 1 per `run.ts:353-367`; `detail` dropped in 2.0 and capped (verified: unused, `stages.ts:761`); `hold` checks; reserved prefixes | §2.1 |
| C-m3 | §2.3 rule 1 contradicts the reference store | Adopted | Configured versus learned; V2 and R3 append A's first checkpoint first | §2.3, §3.4 |
| C-m4 | The table misses producers; HTTP has no shape check; unchanged texts | Adopted | Three rows, the HTTP check, and the unchanged list | §6.1 |
| C-m5 | Evidence: operator information lost; after-settled case; duplicate commit; adjacency | Adopted with change | (a), (c) and (d) as proposed. (b): the after-settled records are listed, and the phase difference is explained rather than aligned, since the board decided 5c as an `uncertain` record | §4.3, §4.4 |
| C-m6 | Suite gaps: rounds, `ctx.now`, `Date` subclass, F4, API costs, X4 without its hook | Adopted with change | All taken; `drainTimings` is removed outright rather than kept as a pacing option or marked provisional | §3 |
| C-m7 | Pins: wrap mode's input; unmapped upstream answers | Adopted | Takes `listTools().tools`; exit 3 | §5.2 |
| C-m8 | Windows exit code; `fchmod` | Adopted | Exit 1; `fchmod` 0600 | §5.3 |
| C-m9 | `readFileSinkRecords` should return `unknown[]` | Adopted | Changed | §5.4 |
| C-m10 | `journalSocketFor` reads the whole journal; allow `{ journal, deployment }` | Adopted with change | The `{ journal, deployment }` option is not taken: the long path depends on the listener's temporary directory and user, and on its own `socketPath` (verified: `listener.ts:156-164`). The cost is documented and bounded by `timeoutMs` | §5.5 |
| C-m11 | List the fallback readers | Adopted | Listed and re-frozen (verified: `hold-view.ts:320-334` is the plan-hold reader) | §8.1 |
| C-m12 | `metrics()` after `destroy()`; Appendix B entries | Adopted | Both | §9, §10 |
| C-n1 | An answer that moves back counts as a failure | Adopted | Verified at `drain.ts:432-436` | §2.2 |
| C-n2 | The operator line's audience covers the approver | Adopted | Reworded | §7 |
| C-OI | Open items: keep truncation but make it visible; bounds; extractor; suffix; line; floor | Adopted | The log line is chosen from its two options; the rest as recommended | §2.1, §11 |
| C-P11 | 20-11: the after-destroy contract; the drain's target and mode; the listener without a journal | Adopted | All three | §5.1 |
| C-P06 | 20-06: grammar and vectors; HTTP shape check; the decision ID's path | Adopted | All three | §6 |
| C-P07 | 20-07: deep copy and freeze; JSON measure; once-per-issuer test with the approver | Adopted | All three | §7 |
| C-P05 | Suite: `ok`, O3, raw answers, multi-round C5 and C6, the one-process line | Adopted | All five | §3 |
| C-P09 | 20-09: check order before reads; V2 and R3 need A's first checkpoint | Adopted | Both | §2.3, §3.4 |
| C-P14 | 20-14: the fallback readers; the reserved prefixes | Adopted | Both | §2.1, §8.1 |
| C-P15 | 20-15: engine IDs outside the frozen list; list the after-settled IDs | Adopted | Both | §8.6 |

**Totals:** 56 findings: 49 adopted, 7 adopted with change, 0 rejected. Inside "adopted with change", these parts were not taken:
- C-m10's `{ journal, deployment }` option;
- G-B6's unescape-and-compare test, replaced by a stricter rule;
- G-M2's D2 opt-out, replaced by advisory D5;
- C-m5 (b)'s alignment of the two phases;
- C-m6's pacing option;
- G-B2's caching of frozen inputs;
- G-m3's streamlined lookup.

### 13.2 Second round (the revised draft)

Both reviews checked their first-round findings against the revised draft. Every first-round finding they marked "partly fixed" is covered by a second-round finding below. `G-R2-` rows are the Gemini review's new findings; `C-N` rows are the fresh-Claude review's.

| ID | Finding | Verdict | Reason | Where |
|---|---|---|---|---|
| G-R2-B1 | PF3 has no input, so `ok` is never true for an engine with `evaluatePlan` | Adopted with change | Both of its fixes at once: `mustNotAllowPlans` is added, and F3 and PF3 run only when their input is given (a `skip` otherwise, not counted in `notChecked`), as C-N2 proposes | §3.2–§3.4, §11 item 2 |
| G-R2-B2 | The outside-principal checks refuse 257–289-byte tenants and every `delegation` array; claim numbers aren't checked finite | Adopted | Tenant at most 289 bytes (`tenantBytes`); `scopes` holds strings and `delegation` hop objects, with no holes; claim numbers finite | §7 |
| G-R2-M1 | `call_tool` is missing from the prefixes; IDs equal to a bare prefix aren't addressed | Adopted | Added, and an ID equal to a prefix is reserved. Verified: `call_tool.shape` (`gate.ts:1169`) is the only such ID, and a scan of the dotted literals in `src/` found no other uncovered family | §2.1 rule 8 |
| G-R2-M2 | `destroy()` drains before it waits for runs; duty stops aren't awaited; the closing refusal reuses journal-only hooks | Adopted with change | Runs come first, until ⌊D/2⌋ rather than its ⌊D/4⌋ (C-N1's split). The four duty stops start at step 1 and are awaited at step 8, bounded by start + D except a compaction in progress. The flag is checked at `callTool`'s entry and in `decide` and `act`, with or without a journal | §5.1, §10 B-20-2, §11 item 1 |
| G-R2-M3 | §4.3 (a)'s result write can overwrite a newer result or bring back a deleted one; `run.ts:471` must change | Adopted | The result write is guarded (the latest execution, no `tombstoneUntil`), in (a) and in (b)'s fall-through. `!late ||` and `late &&` are dropped | §4.3 |
| G-R2-M4 | F1's default `roles` fails every engine that holds for an approver role | Adopted | Without `roles`, F1 checks `approverRole`'s shape only | §3.3, §3.4 |
| G-R2-M5 | `quotaKey`, `userKey` and the claims keys are unbounded | Adopted | 2,048 bytes for both keys; at most 64 claims keys of 256 bytes. MCPack's own principals are held to the same limits, so a sealed one passes when read back | §7 |
| G-R2-m1 | S1 passes a sink that ignores an already-aborted signal | Adopted | S1 requires a rejection or no new acknowledgement; partial writes stay S2's | §2.2, §3.4 |
| G-R2-m2 | The `identity.static` claim is wrong: it is already bounded | Adopted | Corrected: `validateStaticConfig` bounds it at startup (`static.ts:218-239`) | §7 |
| G-R2-m3 | `manifestToolPins` should refuse `Object.prototype` names and `RESERVED_TOOLS` | Adopted | Added. Its premise is slightly off: `loadManifest` accepts both, and startup is what refuses them (`gate.ts:136-144`, `validate.ts:101-109`). The output is now one a deployment can start with | §5.2 |
| G-R2-n1 | Rule 4 should require exactly one `method` | Adopted | Reworded, with vector 31 | §6.2 |
| G-R2-n2 | §3.5's script exits 1 without `fault` | Adopted | Said plainly, with why no outside hook works for the reference file sink | §3.5 |
| C-N1 | §5.1 waits for runs only after the final drain | Adopted | Runs until ⌊D/2⌋, the flush and the drain until ⌊7D/8⌋, the checkpoint and the sink until D | §5.1, §10, §11 item 1 |
| C-N2 | PF3 has no input | Adopted | Both options: the input is added, and F3 and PF3 are conditional | §3.2–§3.4, §11 item 2 |
| C-N3 | The "true worst case" leaves out a compaction in progress | Adopted with change | Stated in the worst case. The abort signal for the compaction tick isn't taken | §5.1 |
| C-N4 | The outside-principal limits refuse MCPack's own values; two keys unbounded; wrong wording | Adopted with change | Tenant 289; the issuer limit is raised to 2,048 rather than adding a configuration cap; `quotaKey` and `userKey` 2,048; wording fixed. Its `validateStaticConfig` change isn't needed: that check already covers `config.developerApprover.principal` (verified, `serve.ts:1134`) | §7 |
| C-N5 | `call_tool` is missing, and the audit can't add it | Adopted | Added. The audit may add or remove entries until 2.0.0, then only add; `watch` and `response` are reserved | §2.1 rule 8 |
| C-N6 | F1's default `roles` | Adopted | As G-R2-M4 | §3.3, §3.4 |
| C-N7 | §4.3 (a) and (b) state the code imprecisely | Adopted | All four: one result per hold, written for the latest execution only; `sideEffects: 'none'` maps a tool error to `failed`; a contradicted success falls through to the full settlement; the quota step's `late` conditions are dropped | §4.3, §4.4 |
| C-N8 | §6.2's vectors | Adopted | Vector 25 is refused first; vector 5 arrives only over HTTP; exactly one `method`; the bracket note, with vectors 31 and 32 | §6.2 |
| C-N9 | A receiver pruning `seen` itself defeats the floor | Adopted | Receivers may delete event IDs, never signature entries | §7.1 |
| C-N10 | Three `checkpointProblem` messages quote input, not two | Adopted | Corrected | §2.3, §10 B-20-7 |

**Also taken from the reviews' section verdicts:** what a sealed principal from before 20-07 over the new limits does when its held call runs (C, §8: refused as unreadable, §8.1); B-20-2, B-20-4 and B-20-11 updated (C, §10).

**Totals:** 22 findings: 18 adopted, 4 adopted with change, 0 rejected. Inside "adopted with change", these parts were not taken:
- G-R2-M2's ⌊D/4⌋ runs deadline, replaced by ⌊D/2⌋;
- C-N3's abort signal for the compaction tick;
- C-N4's configuration cap on issuer URLs, replaced by a higher limit, and its `validateStaticConfig` change, already in place.

**Found in this revision, named by neither review** (each checked in the code):
- **A sealed principal is checked again when it is read** (§8.1), so MCPack's own principals must meet the outside limits. JSON escaping can push a derived `quotaKey` or `userKey` past 2,048 bytes. So the token mapping and the static principal's check apply every limit (§7).
- **The claims allowlist has no limit** in configuration (`config.ts:522-530`). More than 64 names, or a name over 256 bytes, becomes a startup error (§7).
- **An issuer URL has no length limit** in configuration (`config.ts:339-350`). With no configuration cap, by decision, every token from an issuer URL over 2,048 bytes is refused (§7).
- **The dispatched-call count** that step 2 waits for exists only with a journal today (`serve.ts:733-735`). 20-11 counts calls without one too (§5.1).
- **A contradicted success's record** carries `settlement.contradicted`, not `hold.after_settled_not_done` (`hold-store.ts:901-906`). §4.4's amendment said otherwise, and is corrected.
- **The result-write guard** also applies to (b)'s fall-through, which writes the result the same way (§4.3).
- **A quota under-count on the late path.** A failed result from a `sideEffects: 'none'` tool after `settled_done` releases the charge the settlement kept, while the operation stays `completed` (`run.ts:478`, `dead-letter.ts:704-708`). Dropping `late &&` would extend it to on-time results, so 20-08 makes the usage change `keep` for every result after a settlement except a contradicted success (§4.3 (b)).
- **`search_tools` is refused too** while closing, because the flag is checked before the tool's name (§5.1).
- **A re-dispatch of an unreadable request** records the refusal and leaves the dead letter for an operator (`dead-letter.ts:834-840`, §8.1).
- **`callerOf` doesn't apply the check.** It only recomputes a pseudonym and runs nothing (§8.1).
- **The five new limits are placed in `PERSISTED_LIMITS`**, beside the scope limits, so resolver authors can read them (§7).
