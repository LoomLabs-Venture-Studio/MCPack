/**
 * An in-memory journal stand-in for the conformance suite's B1 (contracts
 * draft §3.4): core's own evidence drain and buffer (`createEvidenceDrain`,
 * `EvidenceBuffer`; D-20-05) run over it, unchanged, so a sink is judged by
 * the code that will feed it. Internal, not exported.
 *
 * The stand-in holds a chained sample's journal records (state ones
 * included) in `seq` order, and the drain's position in a versioned map with
 * compare-and-set, as the file store keeps it. The drain runs with the
 * suite's fast timings: no pacing, a short backoff (§3.1). They aren't
 * options, so the drain's scheduling stays internal.
 *
 * @since v2.0 (Phase 20)
 */
import { EvidenceBuffer } from '../evidence/buffer.js';
import { createEvidenceDrain } from '../evidence/drain.js';
import type { DrainStore } from '../evidence/drain.js';
import type { EvidenceSink } from '../evidence/sink.js';
import type { JournalRecord } from '../journal/format.js';
import type { CommitBatch, CommitResult, Versioned } from '../state/store.js';
import { POLICY_HASH } from './records.js';
import { BASE_NOW } from './seeded.js';

/** The suite's drain timings (§3.1): no pacing, a short backoff. */
const FAST_TIMINGS = Object.freeze({ delayMs: 1, pollMs: 10, sendIntervalMs: 0, backoffMs: Object.freeze({ min: 5, max: 50 }) });

/** The longest backoff of the suite's drain, in ms. */
export const FAST_BACKOFF_MAX_MS = FAST_TIMINGS.backoffMs.max;

const seqOf = (record: JournalRecord): number => (record.kind === 'evidence' ? record.record.seq : record.seq);

/** A `DrainStore` over `journal` (records in `seq` order): `readAfter` by binary search, state by compare-and-set. */
export function journalStandIn(journal: readonly JournalRecord[]): DrainStore {
  const state = new Map<string, Versioned<unknown>>();
  let version = 0;
  const headSeq = journal.length === 0 ? 0 : seqOf(journal[journal.length - 1]!);
  return {
    headSeq,
    async readAfter(after: number, opts: { readonly limit?: number } = {}): Promise<readonly JournalRecord[]> {
      let lo = 0;
      let hi = journal.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (seqOf(journal[mid]!) <= after) lo = mid + 1;
        else hi = mid;
      }
      return journal.slice(lo, lo + (opts.limit ?? journal.length));
    },
    async get<T>(key: string): Promise<Versioned<T> | undefined> {
      return state.get(key) as Versioned<T> | undefined;
    },
    async commit(batch: CommitBatch): Promise<CommitResult> {
      for (const [key, expected] of Object.entries(batch.expect ?? {})) {
        if ((state.get(key)?.version ?? 0) !== expected) return { ok: false, conflict: `version:${key}` };
      }
      for (const [key, value] of Object.entries(batch.put)) {
        if (value === null) state.delete(key);
        else state.set(key, { version: (version += 1), value });
      }
      return { ok: true };
    },
  };
}

/** Core's drain and buffer, running over a stand-in (internal). */
export interface StandInDrain {
  readonly buffer: EvidenceBuffer;
  /** Stop the drain: a write in flight is aborted; resolves once nothing runs. */
  stop(): Promise<void>;
}

/**
 * Start core's buffer and drain over `journal`, sending to `sink`, each write
 * aborted past `sinkTimeoutMs`. The buffer has no limit to reach and the disk
 * no reserve to meet, so D9 never refuses here: the drain only drains.
 */
export async function startStandInDrain(journal: readonly JournalRecord[], sink: EvidenceSink, sinkTimeoutMs: number): Promise<StandInDrain> {
  const store = journalStandIn(journal);
  const buffer = new EvidenceBuffer({ limitBytes: Number.MAX_SAFE_INTEGER, log: () => undefined });
  const gateNow = (): number => BASE_NOW;
  await buffer.start({ store, freeBytes: async () => Number.MAX_SAFE_INTEGER, gateNow, policyHash: POLICY_HASH, ackedEvidenceSeq: 0 });
  const drain = createEvidenceDrain({ store, sink, buffer, sinkTimeoutMs, gateNow, ...FAST_TIMINGS });
  await drain.start({ evidenceSeq: 0, seq: 0 });
  return { buffer, stop: () => drain.stop() };
}
