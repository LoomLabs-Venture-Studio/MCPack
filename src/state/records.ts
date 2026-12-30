/**
 * ADR-004-shaped evidence records and hold-event outbox entries, written in
 * the same {@link CommitBatch} as the state change they describe (D-18-08;
 * 17-20 finding 2): the batch commits both or neither, so MCPack's store, not
 * the chat, is the record of approvals.
 *
 * Records follow the union of `19-FORMAT-DRAFT.md` §3 (19-05): caller
 * records ({@link buildCallerEvidence}) and gate records
 * ({@link buildGateEvidence}). Chain fields are the journal's (it assigns
 * `seq`, `evidenceSeq` and the hashes at write time, ADR-001 §4.4; 19-07).
 * Until then they hold the placeholders below: `seq` and `evidenceSeq` are 0
 * and the digests are the all-zero sha384 digest. The store's version of a
 * record's key is its position in the store.
 *
 * Every record and entry is written under `expect: 0`, so a record is never
 * overwritten: writing one twice conflicts.
 *
 * @since v2.0 (Phase 18)
 */
import { randomBytes } from 'node:crypto';
import { PERSISTED_LIMITS } from '../contracts.js';
import { keyedDigest } from '../crypto/digest.js';
import type { LoadedKeyRing } from '../keys/provider.js';
import type { MetaEvidence } from '../contracts.js';
import type {
  CallerEvidenceRecord,
  ClockEvidence,
  CommitBatch,
  CommitResult,
  Digest,
  EvidenceRecord,
  GateEvidenceRecord,
  HoldEvent,
  KeyedDigest,
  StateStore,
} from './store.js';

/** How a store changes an evidence record before it is written, for the stores {@link mapEvidence} made with `shapes`. */
type Shape = (record: EvidenceRecord) => EvidenceRecord;
const SHAPES = new WeakMap<StateStore, Shape>();

/**
 * `to`, taking the shape `from` gives records (a wrapper that changes batches
 * but no record, as the gate's analytics view and its batch hook, keeps it).
 *
 * @since v2.0 (Phase 21)
 */
export function carryEvidenceShape(from: StateStore, to: StateStore): StateStore {
  const shape = SHAPES.get(from);
  if (shape !== undefined) SHAPES.set(to, shape);
  return to;
}

/** Key prefixes of evidence records and outbox entries. */
export const EVIDENCE_PREFIX = 'evidence/';
export const OUTBOX_PREFIX = 'outbox/';

/**
 * Refuse a {@link StateStore.getMany} of a key whose value isn't held in memory: reading it back from disk would give
 * way between the keys.
 *
 * @since v2.0 (Phase 21)
 */
export function assertStateKeys(keys: readonly string[]): void {
  if (keys.some((key) => key.startsWith(EVIDENCE_PREFIX) || key.startsWith(OUTBOX_PREFIX))) {
    throw new Error('MCPack: internal: getMany reads state keys only.');
  }
}

/** The all-zero sha384 digest: the chain placeholder until the journal assigns the chain (19-07). */
export const UNCHAINED: Digest = `sha384:${'0'.repeat(96)}`;

/** `Omit` over each member of a union, so a discriminated union keeps its arms. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** The fields the journal assigns (ADR-001 §4.4) and the version. */
type Assigned = 'v' | 'seq' | 'prev' | 'evidenceSeq' | 'evidencePrev' | 'hash';

/** What a caller supplies for a caller record: everything but the version and the chain fields. */
export type CallerEvidenceInput = DistributiveOmit<CallerEvidenceRecord, Assigned>;

/** What a caller supplies for a gate record: everything but the version and the chain fields. */
export type GateEvidenceInput = DistributiveOmit<GateEvidenceRecord, Assigned>;

/** What a caller supplies for a hold event: everything but the version and `seq`. */
export type HoldEventInput = Omit<HoldEvent, 'v' | 'seq'>;

const TOOL_LABEL = 'mcpack-tool-name-v1';
const bytesOf = (text: string): number => Buffer.byteLength(text, 'utf8');

/**
 * How a caller record names a tool (19-FORMAT-DRAFT §3.2 `ToolRef`; ADR-001
 * §4.6): the name itself when it is one the gate serves (`known`) and at
 * most `PERSISTED_LIMITS.toolNameBytes` (128) UTF-8 bytes; otherwise its
 * keyed hash under the content key and its byte length, never the name.
 *
 * @since v2.0 (Phase 19)
 */
export function toolRefOf(
  contentRing: LoadedKeyRing,
  name: string,
  known = true,
): { readonly tool: string } | { readonly tool: KeyedDigest; readonly toolBytes: number } {
  const bytes = bytesOf(name);
  if (known && bytes <= PERSISTED_LIMITS.toolNameBytes) return { tool: name };
  return { tool: keyedDigest(contentRing, TOOL_LABEL, Buffer.from(name, 'utf8')), toolBytes: bytes };
}

const chainPlaceholders = { v: 0, seq: 0, prev: UNCHAINED, evidenceSeq: 0, evidencePrev: UNCHAINED, hash: UNCHAINED } as const;

/**
 * A caller record (19-FORMAT-DRAFT §3.2), frozen, with the chain
 * placeholders the journal replaces (19-07). The caller fields stay within
 * `PERSISTED_LIMITS` (T-S2): a name given as `tool` without `toolBytes` must
 * fit 128 bytes (use {@link toolRefOf}), and `role` 64 bytes (role names are
 * capped at startup, and a role mapping can only answer a configured one), or
 * the build throws; `rulesFired` keeps the first 16 IDs, in the order given
 * (two engines at stage 7 can fire 16 each), and says so with `cut: ['rulesFired']`.
 *
 * @since v2.0 (Phase 19)
 */
export function buildCallerEvidence(input: CallerEvidenceInput): CallerEvidenceRecord {
  if (typeof input.tool === 'string' && input.toolBytes === undefined && bytesOf(input.tool) > PERSISTED_LIMITS.toolNameBytes) {
    throw new Error(`MCPack: an evidence record names a tool of more than ${PERSISTED_LIMITS.toolNameBytes} bytes in clear.`);
  }
  if (input.role !== null && bytesOf(input.role) > PERSISTED_LIMITS.roleBytes) {
    throw new Error(`MCPack: an evidence record's role is more than ${PERSISTED_LIMITS.roleBytes} bytes.`);
  }
  // Past 16 rules the builder keeps the first 16 of the order it was given and says so (contracts draft §5.3).
  if (input.rulesFired.length > PERSISTED_LIMITS.rulesFired) {
    const cut = mergedCut(input.cut, 'rulesFired');
    return Object.freeze({ ...input, rulesFired: input.rulesFired.slice(0, PERSISTED_LIMITS.rulesFired), cut, ...chainPlaceholders }) as CallerEvidenceRecord;
  }
  return Object.freeze({ ...input, ...chainPlaceholders }) as CallerEvidenceRecord;
}

/**
 * `cut` with `name` added, sorted and without repeats (contracts draft §5.3, "The `cut` field").
 *
 * @since v2.0 (Phase 21)
 */
export function mergedCut(cut: readonly string[] | undefined, name: string): readonly string[] {
  return Object.freeze([...new Set([...(cut ?? []), name])].sort());
}

/**
 * A gate record (19-FORMAT-DRAFT §3.4; D-19-41): about the gate, with no
 * caller fields. Frozen, with the chain placeholders.
 *
 * @since v2.0 (Phase 19)
 */
export function buildGateEvidence(input: GateEvidenceInput): GateEvidenceRecord {
  return Object.freeze({ ...input, ...chainPlaceholders }) as GateEvidenceRecord;
}

/**
 * A `'clock'` gate record (D-18-51; 19-FORMAT-DRAFT §3.4): the gate's clock
 * alarm raised or cleared, or an operator's reset. It names no caller, tool,
 * arguments, outcome or rules (D-19-41; the Phase 18 record carried
 * placeholders for them). Its `ts` is the high-water mark, the gate's time;
 * its decision ID is a fresh `clk_` one. Written without `notAfter`: it
 * reserves nothing and starts nothing.
 *
 * @since v2.0 (Phase 18; caller-free since Phase 19)
 */
export function buildClockEvidence(input: { readonly clock: ClockEvidence; readonly policyHash: Digest }): GateEvidenceRecord {
  return buildGateEvidence({
    ts: input.clock.highWater,
    phase: 'clock',
    decisionId: `clk_${randomBytes(16).toString('base64url')}`,
    policyHash: input.policyHash,
    clock: Object.freeze({ ...input.clock }),
  });
}

/** @since v2.0 (Phase 18) */
export function buildHoldEvent(input: HoldEventInput): HoldEvent {
  return Object.freeze({ ...input, v: 0, seq: 0 });
}

/** One evidence record per decision and phase. */
export function evidenceKey(record: EvidenceRecord): string {
  return `${EVIDENCE_PREFIX}${record.decisionId}/${record.phase}`;
}

export function outboxKey(event: HoldEvent): string {
  return `${OUTBOX_PREFIX}${event.eventId}`;
}

/**
 * A record's size as the journal writer measures it against
 * `PERSISTED_LIMITS.recordBytes`: the UTF-8 of `JSON.stringify([key, value])`,
 * its key included (`recordBytes` in src/journal/file-store.ts). Hold
 * admission measures a hold's records this way, call holds (20-07a, 20-07b)
 * and plan holds (20-RV-2), so the writer never refuses a batch about one.
 *
 * @since v2.0 (Phase 20)
 */
export function recordBytesOf(key: string, value: unknown): number {
  return Buffer.byteLength(JSON.stringify([key, value]), 'utf8');
}

// ─── Exact fitting (contracts draft §5.3) ───────────────────────────────────────

/**
 * A record's size as the journal writer will measure it once the store has
 * stamped and profiled it ({@link recordBytesOf} of the shaped record, its
 * key included): what `PERSISTED_LIMITS.recordBytes` is compared with.
 *
 * @since v2.0 (Phase 21)
 */
export function committedBytesOf(store: StateStore, record: EvidenceRecord): number {
  const shaped = (SHAPES.get(store) ?? ((r: EvidenceRecord) => r))(record);
  return recordBytesOf(evidenceKey(shaped), shaped);
}

/** What a fitting step may cut: the record kinds of §5.3's table. */
export type FitKind =
  /** An enforce `authorized` or a `held` record: steps 1 to 5, so a call keeps its arguments and deciding rules. */
  | 'enforce'
  /** A `denied` record or a watch `authorized`: steps 1 to 7; its core always fits. */
  | 'denied'
  /** A refused plan's record or an unused burst's alert: its arguments only (step 6). */
  | 'plan';

/** The outcome of {@link fitRecord}. */
export interface FitResult {
  /** The record to commit: `record` itself when it fits as built, else the shaped record with steps applied and `cut` set. */
  readonly record: CallerEvidenceRecord;
  /** Whether `bytes` is within the limit, 16,384 inclusive. */
  readonly fits: boolean;
  /** `record` as committed, in bytes. */
  readonly bytes: number;
}

type Fields = Record<string, unknown>;
type Step = (record: CallerEvidenceRecord) => CallerEvidenceRecord | undefined;

const withoutField = (record: CallerEvidenceRecord, name: string, cut: string): CallerEvidenceRecord => {
  const { [name]: _gone, ...rest } = record as unknown as Fields;
  return Object.freeze({ ...rest, cut: mergedCut(record.cut, cut) }) as CallerEvidenceRecord;
};

/**
 * Steps 1 to 3 change `meta` only (`meta` arrives with the request's `_meta`; absent, they cut nothing). `dropped`,
 * `hash` and `truncated` are never cut (contracts draft 5.3).
 */
const metaStep =
  (change: (meta: Fields) => Fields | undefined): Step =>
  (record) => {
    const meta = record.meta as Fields | undefined;
    if (meta === undefined) return undefined;
    const next = change(meta);
    return next === undefined
      ? undefined
      : (Object.freeze({ ...record, meta: Object.freeze(next) as unknown as MetaEvidence, cut: mergedCut(record.cut, 'meta') }) as CallerEvidenceRecord);
  };

const dropKeys =
  (...names: readonly string[]) =>
  (meta: Fields): Fields | undefined => {
    if (!names.some((name) => Object.hasOwn(meta, name))) return undefined;
    const next = { ...meta };
    for (const name of names) delete next[name];
    return next;
  };

/** Step 4 and 5: `scores` past the first `keep` names in sorted order. */
const scoresStep =
  (keep: number): Step =>
  (record) => {
    if (record.scores === undefined) return undefined;
    const names = Object.keys(record.scores).sort();
    if (names.length <= keep) return undefined;
    if (keep === 0) return withoutField(record, 'scores', 'scores');
    const kept: Record<string, number> = {};
    for (const name of names.slice(0, keep)) kept[name] = record.scores[name]!;
    return Object.freeze({ ...record, scores: Object.freeze(kept), cut: mergedCut(record.cut, 'scores') }) as CallerEvidenceRecord;
  };

const STEP_1: Step = metaStep(dropKeys('values', 'redacted'));
const STEP_2: Step = metaStep(dropKeys('wouldDrop'));
const STEP_3: Step = metaStep((meta) => (Array.isArray(meta['received']) && meta['received'].length > 0 ? { ...meta, received: [] } : undefined));
const STEP_4: Step = scoresStep(4);
/** Step 5 takes what step 4 left (up to 4 names), so it keeps none. */
const STEP_5: Step = (record) =>
  record.scores === undefined || Object.keys(record.scores).length === 0 ? undefined : withoutField(record, 'scores', 'scores');
const STEP_6: Step = (record) => (Object.hasOwn(record, 'args') ? withoutField(record, 'args', 'args') : undefined);
const STEP_7: Step = (record) =>
  record.rulesFired.length > 4
    ? (Object.freeze({ ...record, rulesFired: record.rulesFired.slice(0, 4), cut: mergedCut(record.cut, 'rulesFired') }) as CallerEvidenceRecord)
    : undefined;

const FIT_STEPS: Readonly<Record<FitKind, readonly Step[]>> = {
  enforce: [STEP_1, STEP_2, STEP_3, STEP_4, STEP_5],
  denied: [STEP_1, STEP_2, STEP_3, STEP_4, STEP_5, STEP_6, STEP_7],
  plan: [STEP_6],
};

/**
 * Fit a caller record into `PERSISTED_LIMITS.recordBytes` (16,384, inclusive)
 * exactly as the journal writer will measure it (contracts draft §5.3): the
 * store's upstream stamp and evidence profile are applied here before every
 * measurement. A record that fits as built is returned as it is. Otherwise
 * the steps of `kind` run in the draft's order, each stopping the run as soon
 * as the record fits, each counted with the `cut` marker it adds:
 *
 * 1. `meta.values` and `meta.redacted`; 2. `meta.wouldDrop`; 3. `meta.received`,
 * emptied to `[]`; 4. `scores` past the first 4 names in sorted order; 5. the
 * rest of `scores`; 6. `args`; 7. `rulesFired` past its first 4.
 *
 * A step with nothing to cut is skipped, so `cut` names only what was lost.
 * The record's own fields, `facts`, `toolError`, and the deciding rule
 * (first in `rulesFired`, by the caller's order) are never cut. When the last
 * step of `kind` still leaves the record too large, `fits` is false and the
 * caller refuses `record_too_large`.
 *
 * @since v2.0 (Phase 21)
 */
export function fitRecord(store: StateStore, record: CallerEvidenceRecord, kind: FitKind): FitResult {
  const bytes = committedBytesOf(store, record);
  if (bytes <= PERSISTED_LIMITS.recordBytes) return { record, fits: true, bytes };
  let current = (SHAPES.get(store) ?? ((r: EvidenceRecord) => r))(record) as CallerEvidenceRecord;
  let size = bytes;
  for (const step of FIT_STEPS[kind]) {
    const next = step(current);
    if (next === undefined) continue;
    current = next;
    size = committedBytesOf(store, current);
    if (size <= PERSISTED_LIMITS.recordBytes) return { record: current, fits: true, bytes: size };
  }
  // The shaped record's own size, which may be less than `record`'s even with no step taken (a profile dropped args).
  return { record: current, fits: size <= PERSISTED_LIMITS.recordBytes, bytes: size };
}

/**
 * The batch plus its evidence records and outbox entries, each under
 * `expect: 0`. A record whose key the batch already uses is a programming
 * error and throws.
 *
 * @since v2.0 (Phase 18)
 */
export function withRecords(
  batch: CommitBatch,
  records: { readonly evidence?: readonly EvidenceRecord[]; readonly events?: readonly HoldEvent[] },
): CommitBatch {
  const expect: Record<string, number> = { ...batch.expect };
  const put: Record<string, unknown> = { ...batch.put };
  const add = (key: string, value: unknown): void => {
    if (Object.hasOwn(put, key) || Object.hasOwn(expect, key)) {
      throw new Error(`MCPack: the batch already writes ${JSON.stringify(key)}.`);
    }
    expect[key] = 0;
    put[key] = value;
  };
  for (const record of records.evidence ?? []) add(evidenceKey(record), record);
  for (const event of records.events ?? []) add(outboxKey(event), event);
  return batch.notAfter === undefined ? { expect, put } : { expect, put, notAfter: batch.notAfter };
}

/**
 * Commit a refusal's `denied` record on its own, best effort: a store
 * failure changes nothing about the refusal. The record is fitted first
 * ({@link fitRecord}, steps 1 to 7 of the contracts draft §5.3), so a
 * record the limit would refuse loses its smaller fields in the draft's order
 * and says what it lost (`cut`). Only if the store still refuses it as too
 * large is it written again without its arguments, `cut` gaining `'args'`
 * (T-S2).
 *
 * `expect`: the versions the record is written against. Resolves with how the
 * commit ended, undefined when it threw: only a check-back that hands out a
 * stored answer asks (21B, PR 5c). `commit`: what takes the batch, the store
 * unless the hand-out also joins the person's session (21C contracts §2.4).
 *
 * @since v2.0 (Phase 19)
 */
export async function commitDenied(
  store: StateStore,
  record: CallerEvidenceRecord,
  expect: Readonly<Record<string, number>> = {},
  commit: (batch: CommitBatch) => Promise<CommitResult> = (batch) => store.commit(batch),
): Promise<CommitResult | undefined> {
  try {
    const fitted = fitRecord(store, record, 'denied').record;
    const committed = await commit(withRecords({ expect, put: {} }, { evidence: [fitted] }));
    if (committed.ok || committed.conflict !== 'record_too_large' || !Object.hasOwn(fitted, 'args')) return committed;
    const { args: _args, ...rest } = fitted;
    return await commit(withRecords({ expect, put: {} }, { evidence: [Object.freeze({ ...rest, cut: mergedCut(fitted.cut, 'args') }) as CallerEvidenceRecord] }));
  } catch {
    // Best effort: the refusal stands either way.
    return undefined;
  }
}

/**
 * `store`, except that every evidence record a batch writes passes through
 * `change` first (a record it returns unchanged is written as it is). The
 * one place records are adjusted after their builders: the upstream stamp
 * (D-19-39) and the evidence profile (`src/evidence/profile.ts`). The journal
 * hashes what is committed, so after every change (carry C5). The returned
 * store keeps the original's gate clock (the gate reads it for `notAfter`).
 *
 * @since v2.0 (Phase 19)
 */
export function mapEvidence(store: StateStore, change: (record: EvidenceRecord) => EvidenceRecord, shapes = false): StateStore {
  const stamp = (batch: CommitBatch): CommitBatch => {
    let put: Record<string, unknown> | undefined;
    for (const key of Object.keys(batch.put)) {
      if (!key.startsWith(EVIDENCE_PREFIX)) continue;
      const record = batch.put[key] as EvidenceRecord | null;
      if (record === null) continue;
      const next = change(record);
      if (next === record) continue;
      put ??= { ...batch.put };
      put[key] = next;
    }
    return put === undefined ? batch : { ...batch, put };
  };
  const mapped: StateStore = {
    durability: store.durability,
    sharing: store.sharing,
    open: () => store.open(),
    get: (key, opts) => store.get(key, opts),
    getMany: (keys, opts) => store.getMany(keys, opts),
    commit: (batch, opts) => store.commit(stamp(batch), opts),
    scan: (prefix, opts) => store.scan(prefix, opts),
    close: () => store.close(),
  };
  const clock: unknown = (store as { readonly clock?: unknown }).clock;
  const result = clock === undefined ? mapped : Object.assign(mapped, { clock });
  // A pure change (the upstream stamp, the evidence profile) is part of how a record is committed: the fitting code
  // applies it before it measures (`evidenceShapeOf`). Any other change (a counter) is left out, so it runs once.
  const inner = SHAPES.get(store);
  if (shapes) SHAPES.set(result, inner === undefined ? change : (record) => inner(change(record)));
  else if (inner !== undefined) SHAPES.set(result, inner);
  return result;
}

/**
 * Proxy and wrap mode (18-18; D-19-39): `store`, except that every caller
 * record a batch writes whose `tool` the upstream serves gets `upstream`,
 * that upstream's configured ID (`'wrap'` in wrap mode). Records about no
 * upstream tool (a plan's `declare_intent`, a hashed name, a tool-less
 * refusal) and gate records are written unchanged.
 *
 * Every module that writes evidence commits through the gate's one store, so
 * this is the one place the field is added; the builders stay as they are.
 *
 * @since v2.0 (Phase 18)
 */
export function withUpstreamEvidence(store: StateStore, upstreamOf: (tool: string) => string | undefined): StateStore {
  return mapEvidence(store, (record) => {
    if (!('principalKey' in record) || typeof record.tool !== 'string' || record.toolBytes !== undefined) return record;
    const upstream = upstreamOf(record.tool);
    return upstream === undefined ? record : Object.freeze({ ...record, upstream });
  }, true);
}

/** The stores {@link withoutEvidence} made. */
const WITHOUT_EVIDENCE = new WeakSet<StateStore>();

/**
 * A role-only deployment's store (board Q1 (b), D-19-04): with no journal, no
 * rulebook and no risk engine, the deployment runs as v1.1 did, without
 * evidence. `store`, except that every evidence record a batch writes is
 * left out, with its `expect: 0`, before the batch reaches `store`; the rest
 * of the batch (operation, plan and admission records, outbox entries)
 * commits as it was. So no module writes evidence through it, and each
 * module that asks {@link takesEvidence} builds none either. The returned
 * store keeps the original's gate clock.
 *
 * @since v2.0 (Phase 19)
 */
export function withoutEvidence(store: StateStore): StateStore {
  const strip = (batch: CommitBatch): CommitBatch => {
    const keys = Object.keys(batch.put);
    if (!keys.some((key) => key.startsWith(EVIDENCE_PREFIX))) return batch;
    const put: Record<string, unknown> = {};
    for (const key of keys) if (!key.startsWith(EVIDENCE_PREFIX)) put[key] = batch.put[key];
    const expect: Record<string, number> = {};
    for (const [key, version] of Object.entries(batch.expect ?? {})) if (!key.startsWith(EVIDENCE_PREFIX)) expect[key] = version;
    return batch.notAfter === undefined ? { expect, put } : { expect, put, notAfter: batch.notAfter };
  };
  const stripped: StateStore = {
    durability: store.durability,
    sharing: store.sharing,
    open: () => store.open(),
    get: (key, opts) => store.get(key, opts),
    getMany: (keys, opts) => store.getMany(keys, opts),
    commit: (batch, opts) => store.commit(strip(batch), opts),
    scan: (prefix, opts) => store.scan(prefix, opts),
    close: () => store.close(),
  };
  const clock: unknown = (store as { readonly clock?: unknown }).clock;
  const result = clock === undefined ? stripped : Object.assign(stripped, { clock });
  WITHOUT_EVIDENCE.add(result);
  return result;
}

/**
 * Whether evidence records committed through `store` are kept: false only for
 * a store {@link withoutEvidence} made. A module that holds such a store
 * builds no evidence record (D-19-04); the store would leave it out anyway.
 *
 * @since v2.0 (Phase 19)
 */
export function takesEvidence(store: StateStore): boolean {
  return !WITHOUT_EVIDENCE.has(store);
}
