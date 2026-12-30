import { describe, it, expect, expectTypeOf } from 'vitest';
import { isKnownEvidenceRecord } from '../src/index.js';
import type { EmbeddingProvider, MCPackConfig } from '../src/index.js';
import type * as root from '../src/index.js';
import type * as contracts from '../src/contracts.js';
import type * as digest from '../src/crypto/digest.js';
import type * as engine from '../src/engine/risk-engine.js';
import type * as sink from '../src/evidence/sink.js';
import type { StoredExecution } from '../src/holds/hold-store.js';
import type * as store from '../src/state/store.js';

describe('EmbeddingProvider type contract', () => {
  it('accepts a function with the locked signature', () => {
    // Compile-time check: this assignment must typecheck under the locked signature
    // `(texts: string[]) => Promise<number[][]>` per DEC-v11-01.
    const mock: EmbeddingProvider = async (texts) =>
      texts.map(() => [0.1, 0.2, 0.3]);
    expect(typeof mock).toBe('function');
  });

  it('returns one vector per input string (parallel-array contract)', async () => {
    const mock: EmbeddingProvider = async (texts) =>
      texts.map((_, i) => [i, i + 1, i + 2]);
    const out = await mock(['a', 'b', 'c']);
    expect(out).toHaveLength(3);
    expect(out[0]).toEqual([0, 1, 2]);
    expect(out[2]).toEqual([2, 3, 4]);
  });

  it('vectors have consistent dimensionality across the batch', async () => {
    const mock: EmbeddingProvider = async (texts) => texts.map(() => [0.5, 0.5]);
    const out = await mock(['x', 'y', 'z']);
    const dims = out.map((v) => v.length);
    expect(new Set(dims).size).toBe(1);
    expect(dims[0]).toBe(2);
  });

  it('returns empty array for empty input', async () => {
    const mock: EmbeddingProvider = async (texts) => texts.map(() => [0]);
    const out = await mock([]);
    expect(out).toEqual([]);
  });
});

describe('MCPackConfig.embeddings shape', () => {
  it('compiles when embeddings is omitted (v1.0 callsite preserved)', () => {
    // REQ-v11-embeddings-optional-config + DEC-v11-02 + REQ-v11-backward-compat:
    // existing v1.0 callers MUST be able to construct an MCPackConfig with no embeddings field.
    const cfg: MCPackConfig = {};
    expect(cfg.embeddings).toBeUndefined();
  });

  it('compiles when embeddings is provided with provider only', () => {
    const provider: EmbeddingProvider = async (t) => t.map(() => [0]);
    const cfg: MCPackConfig = { embeddings: { provider } };
    expect(cfg.embeddings?.provider).toBe(provider);
    expect(cfg.embeddings?.weights).toBeUndefined();
  });

  it('compiles when embeddings includes weights', () => {
    const provider: EmbeddingProvider = async (t) => t.map(() => [0]);
    const cfg: MCPackConfig = {
      embeddings: {
        provider,
        weights: { semanticWeight: 0.7, keywordWeight: 0.3 },
      },
    };
    expect(cfg.embeddings?.weights?.semanticWeight).toBe(0.7);
    expect(cfg.embeddings?.weights?.keywordWeight).toBe(0.3);
  });
});

// ─── The contract move (20-14b) ────────────────────────────────────────────────
//
// 20-14b moved the adapter types of the contracts draft (§2) and the hash and
// evidence types they use into src/contracts.ts. These checks are compile-time
// (npm run typecheck:test): each public name is one type wherever it is
// imported from, and a few shapes are the ones declared before the move
// (790ea67), copied here without their comments.

/** Assignable both ways (readonly aside, which assignability ignores; toEqualTypeOf checks it). */
type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

type Outcome0 = 'allow' | 'deny' | 'hold';
type Severity0 = 'low' | 'medium' | 'high' | 'critical';
type HashAlg0 = 'sha256' | 'sha384' | 'sha512';
type Digest0 = `${HashAlg0}:${string}`;
type KeyedDigest0 = `hmac-${HashAlg0}:${string}:${string}`;
interface HashSetting0 {
  readonly alg: HashAlg0;
  readonly contentKeyId: string;
  readonly principalKeyId: string;
}
interface RuleHit0 {
  readonly id: string;
  readonly severity?: Severity0;
  readonly detail?: string;
}
interface Limits0 {
  readonly calls?: number;
  readonly measure?: number;
}
interface Decision0 {
  readonly outcome: Outcome0;
  readonly decisionId: string;
  readonly policyHash: Digest0;
  readonly engine: { readonly name: string; readonly version: string };
  readonly scores: Readonly<Record<string, number>>;
  readonly rulesFired: readonly RuleHit0[];
  readonly hold?: { readonly reason: string; readonly approverRole?: string };
}
interface PlanView0 {
  readonly id: string;
  readonly tools: readonly string[];
  readonly limits: Readonly<Record<string, Required<Limits0>>>;
  readonly used: Readonly<Record<string, Required<Limits0>>>;
  readonly targets: Readonly<Record<string, readonly string[]>>;
  readonly expiresAt: number;
}
interface CallContext0 {
  readonly decisionId: string;
  readonly principal: root.Principal;
  readonly role: string | undefined;
  readonly tool: { readonly name: string; readonly sensitive: boolean; readonly needsPlan: boolean };
  readonly args: Readonly<Record<string, unknown>>;
  readonly canonicalArgs: string;
  readonly plan?: PlanView0;
  readonly remaining?: { readonly plan?: Limits0; readonly principal?: Limits0 };
  readonly target?: readonly { readonly hash: KeyedDigest0; readonly usedInWindow: number }[];
  readonly usedInWindow?: number;
  readonly policyHash: Digest0;
  readonly mode: root.GateMode;
  readonly now: number;
  readonly session?: SessionView0;
}
interface SessionView0 {
  readonly startedAt: number;
  readonly scores: Readonly<Record<string, number>>;
  readonly scoresFull: boolean;
  readonly tools: readonly string[];
  readonly toolsFull: boolean;
  readonly dataClasses: readonly string[];
  readonly dataClassesFull: boolean;
  readonly unscreened: readonly {
    readonly reason: 'response_timeout' | 'response_error' | 'response_skipped' | (string & {});
    readonly until: number;
  }[];
}
interface ProjectedPart0 {
  readonly type: string;
  readonly bytes: number;
  readonly text?: string;
  readonly mimeType?: string;
  readonly uri?: string;
}
interface ResultProjection0 {
  readonly isError: boolean;
  readonly parts: readonly ProjectedPart0[];
  readonly partCount: number;
  readonly structured?: unknown;
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly truncated: boolean;
}
interface ResponseOutput0 {
  readonly scores: Readonly<Record<string, number>>;
  readonly rulesFired: readonly RuleHit0[];
}
interface PlanRequest0 {
  readonly goal: string;
  readonly tools: readonly string[];
  readonly limits?: Readonly<Record<string, { readonly max_calls?: number; readonly max_measure?: number }>>;
  readonly expires_in_seconds?: number;
  readonly targets?: Readonly<Record<string, readonly (string | readonly string[])[]>>;
}
interface PlanContext0 {
  readonly decisionId: string;
  readonly principal: root.Principal;
  readonly role: string | undefined;
  readonly request: PlanRequest0;
  readonly caps: Readonly<Record<string, Required<Limits0>>>;
  readonly policyHash: Digest0;
  readonly mode: root.GateMode;
  readonly now: number;
}
interface RiskEngine0 {
  readonly name: string;
  readonly version: string;
  evaluateCall(ctx: CallContext0, signal: AbortSignal): Decision0 | Promise<Decision0>;
  evaluatePlan?(ctx: PlanContext0, signal: AbortSignal): Decision0 | Promise<Decision0>;
  evaluateResponse?(ctx: CallContext0 & { readonly response: ResultProjection0 }, signal: AbortSignal): ResponseOutput0 | Promise<ResponseOutput0>;
}
interface Checkpoint0 {
  readonly v: 0;
  readonly deployment: string;
  readonly seq: number;
  readonly head: Digest0;
  readonly evidenceSeq: number;
  readonly evidenceHead: Digest0;
  readonly policyHash: Digest0;
  readonly setting: HashSetting0;
  readonly ts: number;
  readonly prev: Digest0 | null;
}
interface CheckpointStore0 {
  readonly location: 'local' | 'remote';
  readonly destination: string;
  append(cp: Checkpoint0, signal: AbortSignal): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: 'conflict' }>;
  latest(signal: AbortSignal): Promise<Checkpoint0 | null>;
}
type UnknownPhaseRecord0 = Omit<contracts.EvidenceBase, 'phase'> & { readonly phase: string } & { readonly [field: string]: unknown };
interface EvidenceSink0 {
  readonly name: string;
  readonly destination: string;
  /** Phase 21C: a record of a later version's phase may be among them (docs/contracts.md §9.1). */
  write(batch: readonly (root.EvidenceRecord | UnknownPhaseRecord0)[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }>;
  readonly checkpoints?: CheckpointStore0;
  close(): Promise<void>;
}
interface TruncatedFact0 {
  readonly truncated: true;
  readonly hash: KeyedDigest0;
  readonly bytes: number;
}
type Facts0 = Readonly<Record<string, string | number | boolean | TruncatedFact0>>;
type EvidencePhase0 =
  | 'authorized' | 'completed' | 'denied' | 'held' | 'uncertain' | 'expired' | 'plan' | 'approval' | 'dead_letter'
  | 'checkpoint' | 'gap' | 'alarm_gap' | 'clock' | 'start';
interface ClockEvidence0 {
  readonly event: 'raised' | 'cleared' | 'reset';
  readonly wall: number;
  readonly highWater: number;
  readonly stepMs: number;
  readonly expiredAtReset?: number;
}
interface ApprovalEvidence0 {
  readonly decision: 'approve' | 'deny' | 'settle_done' | 'settle_not_done' | 'redispatch';
  readonly executionId?: string;
  readonly newExecutionId?: string;
  readonly resultRef?: string;
  readonly proofRef?: string;
  readonly proofVerified?: boolean;
  readonly override?: boolean;
  readonly reason?: string;
  readonly approverKey: KeyedDigest0;
  readonly approverRole: string;
  readonly approverKind: 'verified' | 'static';
  readonly selfApproval: boolean;
  readonly statementDigest: Digest0;
  readonly actionDigest: Digest0;
  readonly attestation?: string;
}
interface ExecutionRecord0 {
  readonly id: string;
  readonly attempt: number;
  readonly startedAt: number;
  readonly reservedAt: number;
  readonly deadline: number;
  readonly outcome: 'running' | 'completed' | 'failed' | 'uncertain' | 'settled_done' | 'settled_not_done';
  readonly errorClass?: root.ExecutionErrorClass;
  readonly finishedAt?: number;
  /** Both added in 21B (A-21B-4). */
  readonly notSent?: true;
  readonly httpStatus?: number;
  readonly contradicted?: true;
}

describe('the refusal lists are open (21D, F7)', () => {
  it('each takes a value a later version adds, so a switch over it needs a default', () => {
    expectTypeOf<'newer'>().toExtend<root.HoldRefusal>();
    expectTypeOf<'newer'>().toExtend<root.ApprovalRefusal>();
    expectTypeOf<'newer'>().toExtend<root.DeadLetterRefusal>();
    expectTypeOf<'newer'>().toExtend<root.ExecutionErrorClass>();
  });
});

describe('the contract move keeps every public type (20-14b)', () => {
  it('each moved name is one type: from the package root, src/contracts.ts and its old module', () => {
    expectTypeOf<root.Outcome>().toEqualTypeOf<contracts.Outcome>();
    expectTypeOf<engine.Outcome>().toEqualTypeOf<contracts.Outcome>();
    expectTypeOf<store.Outcome>().toEqualTypeOf<contracts.Outcome>();
    expectTypeOf<root.HashAlg>().toEqualTypeOf<contracts.HashAlg>();
    expectTypeOf<digest.HashAlg>().toEqualTypeOf<contracts.HashAlg>();
    expectTypeOf<store.HashAlg>().toEqualTypeOf<contracts.HashAlg>();
    expectTypeOf<root.Digest>().toEqualTypeOf<contracts.Digest>();
    expectTypeOf<digest.Digest>().toEqualTypeOf<contracts.Digest>();
    expectTypeOf<store.Digest>().toEqualTypeOf<contracts.Digest>();
    expectTypeOf<root.KeyedDigest>().toEqualTypeOf<contracts.KeyedDigest>();
    expectTypeOf<digest.KeyedDigest>().toEqualTypeOf<contracts.KeyedDigest>();
    expectTypeOf<store.KeyedDigest>().toEqualTypeOf<contracts.KeyedDigest>();
    expectTypeOf<root.HashSetting>().toEqualTypeOf<contracts.HashSetting>();
    expectTypeOf<store.HashSetting>().toEqualTypeOf<contracts.HashSetting>();
    expectTypeOf<root.RiskEngine>().toEqualTypeOf<contracts.RiskEngine>();
    expectTypeOf<engine.RiskEngine>().toEqualTypeOf<contracts.RiskEngine>();
    expectTypeOf<engine.CallContext>().toEqualTypeOf<contracts.CallContext>();
    expectTypeOf<engine.PlanContext>().toEqualTypeOf<contracts.PlanContext>();
    expectTypeOf<engine.Decision>().toEqualTypeOf<contracts.Decision>();
    expectTypeOf<root.EvidenceSink>().toEqualTypeOf<contracts.EvidenceSink>();
    expectTypeOf<sink.EvidenceSink>().toEqualTypeOf<contracts.EvidenceSink>();
    expectTypeOf<sink.CheckpointStore>().toEqualTypeOf<contracts.CheckpointStore>();
    expectTypeOf<sink.Checkpoint>().toEqualTypeOf<contracts.Checkpoint>();
    expectTypeOf<root.EvidenceRecord>().toEqualTypeOf<contracts.EvidenceRecord>();
    expectTypeOf<store.EvidenceRecord>().toEqualTypeOf<contracts.EvidenceRecord>();
    expectTypeOf<store.CallerEvidenceRecord>().toEqualTypeOf<contracts.CallerEvidenceRecord>();
    expectTypeOf<store.GateEvidenceRecord>().toEqualTypeOf<contracts.GateEvidenceRecord>();
    expectTypeOf<store.ApprovalEvidence>().toEqualTypeOf<contracts.ApprovalEvidence>();
  });

  it('the engine types keep their shapes (§2.1)', () => {
    expectTypeOf<root.Outcome>().toEqualTypeOf<Outcome0>();
    expectTypeOf<root.Severity>().toEqualTypeOf<Severity0>();
    expectTypeOf<root.RuleHit>().toEqualTypeOf<RuleHit0>();
    expectTypeOf<root.Limits>().toEqualTypeOf<Limits0>();
    expectTypeOf<root.Decision>().toEqualTypeOf<Decision0>();
    expectTypeOf<root.PlanView>().toEqualTypeOf<PlanView0>();
    expectTypeOf<root.CallContext>().toEqualTypeOf<CallContext0>();
    expectTypeOf<root.PlanRequest>().toEqualTypeOf<PlanRequest0>();
    expectTypeOf<root.PlanContext>().toEqualTypeOf<PlanContext0>();
    expectTypeOf<root.RiskEngine>().toEqualTypeOf<RiskEngine0>();
    expectTypeOf<Mutual<root.RiskEngine, RiskEngine0>>().toEqualTypeOf<true>();
    expectTypeOf<Mutual<root.CallContext, CallContext0>>().toEqualTypeOf<true>();
  });

  it('the hook and session types are exported, one type each, with the signed shapes (21C, FZ-1)', () => {
    expectTypeOf<root.ProjectedPart>().toEqualTypeOf<contracts.ProjectedPart>();
    expectTypeOf<root.ResultProjection>().toEqualTypeOf<contracts.ResultProjection>();
    expectTypeOf<root.ResponseContext>().toEqualTypeOf<contracts.ResponseContext>();
    expectTypeOf<root.ResponseOutput>().toEqualTypeOf<contracts.ResponseOutput>();
    expectTypeOf<root.UnscreenedReason>().toEqualTypeOf<contracts.UnscreenedReason>();
    expectTypeOf<root.UnscreenedMark>().toEqualTypeOf<contracts.UnscreenedMark>();
    expectTypeOf<root.SessionView>().toEqualTypeOf<contracts.SessionView>();
    expectTypeOf<Mutual<root.ProjectedPart, ProjectedPart0>>().toEqualTypeOf<true>();
    expectTypeOf<Mutual<root.ResultProjection, ResultProjection0>>().toEqualTypeOf<true>();
    expectTypeOf<Mutual<root.ResponseOutput, ResponseOutput0>>().toEqualTypeOf<true>();
    expectTypeOf<Mutual<root.SessionView, SessionView0>>().toEqualTypeOf<true>();
    expectTypeOf<root.ResponseContext['response']>().toEqualTypeOf<contracts.ResultProjection>();
  });

  it('the sink, the checkpoint store and the checkpoint keep their shapes (§2.2 to §2.4)', () => {
    expectTypeOf<root.Checkpoint>().toEqualTypeOf<Checkpoint0>();
    expectTypeOf<root.CheckpointStore>().toEqualTypeOf<CheckpointStore0>();
    expectTypeOf<root.EvidenceSink>().toEqualTypeOf<EvidenceSink0>();
    expectTypeOf<Mutual<root.Checkpoint, Checkpoint0>>().toEqualTypeOf<true>();
    expectTypeOf<Mutual<root.EvidenceSink, EvidenceSink0>>().toEqualTypeOf<true>();
  });

  it('the hash and evidence types keep their shapes (§4, §8.3)', () => {
    expectTypeOf<root.HashAlg>().toEqualTypeOf<HashAlg0>();
    expectTypeOf<root.Digest>().toEqualTypeOf<Digest0>();
    expectTypeOf<root.KeyedDigest>().toEqualTypeOf<KeyedDigest0>();
    expectTypeOf<root.HashSetting>().toEqualTypeOf<HashSetting0>();
    expectTypeOf<root.TruncatedFact>().toEqualTypeOf<TruncatedFact0>();
    expectTypeOf<root.Facts>().toEqualTypeOf<Facts0>();
    expectTypeOf<root.EvidencePhase>().toEqualTypeOf<EvidencePhase0>();
    expectTypeOf<root.ClockEvidence>().toEqualTypeOf<ClockEvidence0>();
    expectTypeOf<root.ApprovalEvidence>().toEqualTypeOf<ApprovalEvidence0>();
    expectTypeOf<root.EvidenceRecord>().toEqualTypeOf<root.CallerEvidenceRecord | root.GateEvidenceRecord>();
    expectTypeOf<root.CallerEvidenceRecord['outcome']>().toEqualTypeOf<Outcome0>();
    expectTypeOf<root.CallerEvidenceRecord['facts']>().toEqualTypeOf<Facts0 | null>();
    expectTypeOf<root.CallerEvidenceRecord['principalKey']>().toEqualTypeOf<KeyedDigest0>();
    expectTypeOf<root.EvidenceRecord['hash']>().toEqualTypeOf<Digest0>();
    expectTypeOf<root.EvidenceRecord['phase']>().toEqualTypeOf<EvidencePhase0>();
    expectTypeOf<Extract<root.GateEvidenceRecord, { readonly phase: 'checkpoint' }>['nextHash']>().toEqualTypeOf<HashSetting0>();
    expectTypeOf<Extract<root.GateEvidenceRecord, { readonly phase: 'clock' }>['clock']>().toEqualTypeOf<ClockEvidence0>();
    expectTypeOf<Extract<root.GateEvidenceRecord, { readonly phase: 'start' }>['start']>().toEqualTypeOf<root.StartEvidence>();
    expectTypeOf<root.StartEvidence>().toEqualTypeOf<{
      readonly mode: 'enforce' | 'watch'; readonly generation: number | null; readonly stdioServers: readonly string[]; readonly declaration: readonly string[];
    }>();
  });

  it('the public ExecutionRecord keeps its name and shape; the stored execution is StoredExecution', () => {
    expectTypeOf<root.ExecutionRecord>().toEqualTypeOf<ExecutionRecord0>();
    expectTypeOf<StoredExecution>().not.toEqualTypeOf<root.ExecutionRecord>();
    expectTypeOf<StoredExecution['opKey']>().toEqualTypeOf<string>();
  });
});

// ─── CF-2: a sink written before 21C (docs/contracts.md §9.4) ─────────────────

/** A sink that says it takes the known records only, as every sink did before 21C, in the forms an adapter takes. */
class OlderSinkClass implements root.EvidenceSink {
  readonly name = 'class';
  readonly destination = 'test:class';
  readonly held: root.EvidenceRecord[] = [];
  async write(batch: readonly root.EvidenceRecord[], _signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }> {
    this.held.push(...batch);
    return { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq };
  }
  async close(): Promise<void> {}
}

describe('CF-2: a sink written against the narrower type', () => {
  const held: root.EvidenceRecord[] = [];
  const keep = async (batch: readonly root.EvidenceRecord[]): Promise<{ readonly ackedThroughSeq: number }> => {
    held.push(...batch);
    return { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq };
  };
  // The three forms, each assigned without a cast: a method, a function in a property, a class.
  const method: root.EvidenceSink = {
    name: 'method',
    destination: 'test:method',
    write(batch: readonly root.EvidenceRecord[]) {
      return keep(batch);
    },
    async close() {},
  };
  const property: root.EvidenceSink = { name: 'property', destination: 'test:property', write: keep, close: async () => undefined };
  const instance = new OlderSinkClass();
  const sinks: readonly root.EvidenceSink[] = [method, property, instance];

  it('compiles in its three forms, and is handed a later version\'s record at run time all the same', async () => {
    const record: root.UnknownPhaseRecord = {
      v: 0, seq: 2, ts: 1, phase: 'response', decisionId: 'x_1', policyHash: 'sha384:00', prev: 'sha384:00', evidenceSeq: 2, evidencePrev: 'sha384:00', hash: 'sha384:00', own: { any: 1 },
    };
    const batch: readonly root.EvidenceWireRecord[] = [record];
    for (const s of sinks) expect(await s.write(batch, new AbortController().signal)).toEqual({ ackedThroughSeq: 2 });
    expect([held, instance.held]).toEqual([[record, record], [record]]);
  });

  it('a wire record is narrowed by the guard only; after it, a switch over the known phases is exhaustive', () => {
    const kind = (record: root.EvidenceWireRecord): string => {
      // @ts-expect-error comparing the phase doesn't narrow: a later version's record has no typed outcome
      if (record.phase === 'authorized') void (record.outcome satisfies root.Outcome);
      // @ts-expect-error a sink whose batch has no type of its own gets wire records, so it needs the guard too
      const untyped: root.EvidenceSink['write'] = async (batch) => keep(batch);
      void untyped;
      if (!isKnownEvidenceRecord(record)) {
        expectTypeOf(record).toEqualTypeOf<root.UnknownPhaseRecord>();
        return `later: ${record.phase}`;
      }
      expectTypeOf(record).toEqualTypeOf<root.EvidenceRecord>();
      switch (record.phase) {
        case 'authorized': case 'completed': case 'denied': case 'held': case 'uncertain': case 'expired': case 'plan': case 'approval': case 'dead_letter':
          return record.outcome;
        case 'checkpoint':
          return record.reason;
        case 'gap':
          return record.cause;
        case 'alarm_gap':
          return `${record.unverifiable.fromSeq}`;
        case 'clock':
          return record.clock.event;
        case 'start':
          return record.start.mode;
        default:
          return record satisfies never;
      }
    };
    const base = { v: 0, seq: 2, ts: 1, decisionId: 'x_1' };
    expect(kind({ ...base, phase: 'response' } as unknown as root.EvidenceWireRecord)).toBe('later: response');
    expect(kind({ ...base, phase: 'denied', outcome: 'deny' } as unknown as root.EvidenceWireRecord)).toBe('deny');
    expect(kind({ ...base, phase: 'gap', cause: 'torn_tail' } as unknown as root.EvidenceWireRecord)).toBe('torn_tail');
  });

  it('the wire types are the package root\'s and src/contracts.ts\'s', () => {
    expectTypeOf<root.UnknownPhaseRecord>().toEqualTypeOf<contracts.UnknownPhaseRecord>();
    expectTypeOf<root.EvidenceWireRecord>().toEqualTypeOf<contracts.EvidenceRecord | contracts.UnknownPhaseRecord>();
    expectTypeOf<Parameters<root.EvidenceSink['write']>[0]>().toEqualTypeOf<readonly root.EvidenceWireRecord[]>();
  });
});
