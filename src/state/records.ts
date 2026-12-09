/**
 * ADR-004-shaped evidence records and hold-event outbox entries, written in
 * the same {@link CommitBatch} as the state change they describe (D-18-08;
 * 17-20 finding 2): the batch commits both or neither, so MCPack's store, not
 * the chat, is the record of approvals.
 *
 * Chain fields are Phase 19's (the journal assigns `seq`, `evidenceSeq` and
 * the hashes at write time, ADR-001 §4.4). Until then they hold the
 * placeholders below: `seq` and `evidenceSeq` are 0 and the digests are the
 * all-zero sha384 digest. The store's version of a record's key is its
 * position in the store.
 *
 * Every record and entry is written under `expect: 0`, so a record is never
 * overwritten: writing one twice conflicts.
 *
 * @since v2.0 (Phase 18)
 */
import { randomBytes } from 'node:crypto';
import type { ClockEvidence, CommitBatch, Digest, EvidenceRecord, HoldEvent, KeyedDigest, StateStore } from './store.js';

/** Key prefixes of evidence records and outbox entries. */
export const EVIDENCE_PREFIX = 'evidence/';
export const OUTBOX_PREFIX = 'outbox/';

/** The all-zero sha384 digest: the chain placeholder until Phase 19. */
export const UNCHAINED: Digest = `sha384:${'0'.repeat(96)}`;

/** What a caller supplies for an evidence record: everything but the version and the chain fields. */
export type EvidenceInput = Omit<EvidenceRecord, 'v' | 'seq' | 'prev' | 'evidenceSeq' | 'evidencePrev' | 'hash'>;

/** What a caller supplies for a hold event: everything but the version and `seq`. */
export type HoldEventInput = Omit<HoldEvent, 'v' | 'seq'>;

/** @since v2.0 (Phase 18) */
export function buildEvidenceRecord(input: EvidenceInput): EvidenceRecord {
  return Object.freeze({
    ...input,
    v: 0,
    seq: 0,
    prev: UNCHAINED,
    evidenceSeq: 0,
    evidencePrev: UNCHAINED,
    hash: UNCHAINED,
  });
}

/**
 * A `'clock'` evidence record (D-18-51): the gate's clock alarm raised or
 * cleared. It is about the gate, not a caller, so it names no principal (the
 * all-zero keyed digest under `keyId`, the content key the gate's other
 * principal keys name), no tool (`''`) and no arguments. Its `ts` is the
 * high-water mark, the gate's time; its decision ID is a fresh `clk_` one.
 * Written without `notAfter`: it reserves nothing and starts nothing.
 *
 * @since v2.0 (Phase 18)
 */
export function buildClockEvidence(input: { readonly clock: ClockEvidence; readonly keyId: string; readonly policyHash: Digest }): EvidenceRecord {
  const principalKey: KeyedDigest = `hmac-sha384:${input.keyId}:${'0'.repeat(96)}`;
  return buildEvidenceRecord({
    ts: input.clock.highWater,
    phase: 'clock',
    decisionId: `clk_${randomBytes(16).toString('base64url')}`,
    principalKey,
    tool: '',
    argHash: null,
    // Raised: the gate refuses time-sensitive actions; cleared: it allows them again.
    outcome: input.clock.event === 'raised' ? 'deny' : 'allow',
    rulesFired: [input.clock.event === 'raised' ? 'clock.alarm_raised' : 'clock.alarm_cleared'],
    planId: null,
    holdId: null,
    policyHash: input.policyHash,
    facts: null,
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
 * Proxy mode (18-18): `store`, except that every evidence record a batch
 * writes whose `tool` the upstream serves gets `upstream`, that upstream's
 * configured ID. Records about no upstream tool (a plan's `declare_intent`,
 * a hashed over-long name) are written unchanged, and so is everything else.
 *
 * Every module that writes evidence commits through the gate's one store, so
 * this is the one place the field is added; the builders stay as they are.
 * The returned store keeps the original's gate clock (the gate reads it for
 * `notAfter`).
 *
 * @since v2.0 (Phase 18)
 */
export function withUpstreamEvidence(store: StateStore, upstreamOf: (tool: string) => string | undefined): StateStore {
  const stamp = (batch: CommitBatch): CommitBatch => {
    let put: Record<string, unknown> | undefined;
    for (const key of Object.keys(batch.put)) {
      if (!key.startsWith(EVIDENCE_PREFIX)) continue;
      const record = batch.put[key] as Partial<EvidenceRecord> | null;
      if (typeof record?.tool !== 'string') continue;
      const upstream = upstreamOf(record.tool);
      if (upstream === undefined) continue;
      put ??= { ...batch.put };
      put[key] = Object.freeze({ ...record, upstream });
    }
    return put === undefined ? batch : { ...batch, put };
  };
  const stamped: StateStore = {
    durability: store.durability,
    sharing: store.sharing,
    open: () => store.open(),
    get: (key, opts) => store.get(key, opts),
    commit: (batch, opts) => store.commit(stamp(batch), opts),
    scan: (prefix, opts) => store.scan(prefix, opts),
    close: () => store.close(),
  };
  const clock: unknown = (store as { readonly clock?: unknown }).clock;
  return clock === undefined ? stamped : Object.assign(stamped, { clock });
}
