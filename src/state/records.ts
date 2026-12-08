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
import type { CommitBatch, Digest, EvidenceRecord, HoldEvent } from './store.js';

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
