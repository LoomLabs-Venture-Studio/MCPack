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
import type {
  CallerEvidenceRecord,
  ClockEvidence,
  CommitBatch,
  Digest,
  EvidenceRecord,
  GateEvidenceRecord,
  HoldEvent,
  KeyedDigest,
  StateStore,
} from './store.js';

/** Key prefixes of evidence records and outbox entries. */
export const EVIDENCE_PREFIX = 'evidence/';
export const OUTBOX_PREFIX = 'outbox/';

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
 * the build throws; `rulesFired` keeps the first 16 IDs, in the order they
 * fired (two engines at stage 7 can fire 16 each).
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
  const rulesFired =
    input.rulesFired.length > PERSISTED_LIMITS.rulesFired ? input.rulesFired.slice(0, PERSISTED_LIMITS.rulesFired) : input.rulesFired;
  return Object.freeze({ ...input, rulesFired, ...chainPlaceholders }) as CallerEvidenceRecord;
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
 * failure changes nothing about the refusal. A record whose arguments (the
 * `raw` profile) push it past the record limit is written again without
 * them, so the refusal still leaves its record (T-S2).
 *
 * @since v2.0 (Phase 19)
 */
export async function commitDenied(store: StateStore, record: CallerEvidenceRecord): Promise<void> {
  try {
    const committed = await store.commit(withRecords({ put: {} }, { evidence: [record] }));
    if (committed.ok || committed.conflict !== 'record_too_large' || !Object.hasOwn(record, 'args')) return;
    const { args: _args, ...rest } = record;
    await store.commit(withRecords({ put: {} }, { evidence: [Object.freeze(rest) as CallerEvidenceRecord] }));
  } catch {
    // Best effort: the refusal stands either way.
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
export function mapEvidence(store: StateStore, change: (record: EvidenceRecord) => EvidenceRecord): StateStore {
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
    commit: (batch, opts) => store.commit(stamp(batch), opts),
    scan: (prefix, opts) => store.scan(prefix, opts),
    close: () => store.close(),
  };
  const clock: unknown = (store as { readonly clock?: unknown }).clock;
  return clock === undefined ? mapped : Object.assign(mapped, { clock });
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
  });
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
