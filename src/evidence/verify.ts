/**
 * Verifying evidence offline (19-FORMAT-DRAFT §2.4, §10; ADR-001 §4.4; red
 * team RT-02; T-C6; plan 19-04).
 *
 * {@link verifyEvidenceChain} **[PUBLIC, STABLE]** checks what a sink holds,
 * from its records alone: `evidenceSeq` contiguous, each `evidencePrev` the
 * previous record's `hash`, and each `hash` recomputed with §2.4's recipe
 * under the setting for the record. The main chain's `prev` can't be checked
 * there (the sink never sees state records), but `hash` covers it. The board
 * approved it as a public export on 2026-12-09 (§10).
 *
 * {@link verifyJournal} **[INTERNAL]** is the whole-journal verifier behind
 * `mcpack journal verify` (19-10): recovery's checks, read-only.
 *
 * @since v2.0 (Phase 19)
 */
import type { EvidenceRecord, EvidenceWireRecord } from '../contracts.js';
import type { Digest } from '../crypto/digest.js';
import type { ChainOptions } from '../journal/chain.js';
import { createFileOps, type FileOps } from '../journal/fileops.js';
import { inspectJournal, type JournalReport } from '../journal/recover.js';
import type { HashSetting } from '../state/store.js';
import {
  evidenceTagMismatch,
  methodRank,
  recordHash,
  sameSetting,
  zeroDigest,
} from '../journal/chain.js';
import {
  checkRecordShape,
  EVIDENCE_PHASES,
  isHashSetting,
  parseDigest,
  type ChainedEvidence,
  type CheckpointReason,
  type EvidenceEnvelope,
} from '../journal/format.js';

/**
 * True when this version knows the record's phase. It looks at the phase only: give it a record that a sink received or
 * that `verifyEvidenceChain` accepted. Comparing `record.phase` yourself doesn't narrow the type. @since v2.0 (Phase 21)
 */
export function isKnownEvidenceRecord(record: EvidenceWireRecord): record is EvidenceRecord {
  return (EVIDENCE_PHASES as readonly string[]).includes(record.phase);
}

/**
 * Options of {@link verifyEvidenceChain}.
 *
 * @since v2.0 (Phase 19)
 */
export interface EvidenceChainOptions {
  /**
   * The hash setting in force at the first record given. A `first` or
   * `restatement` checkpoint must restate it; a `switch` checkpoint changes it
   * from the next record on.
   */
  readonly setting: HashSetting;
  /**
   * The evidence record just before the first one given, when the records
   * don't start at `evidenceSeq` 1 (an earlier file, or a checkpoint's
   * `evidenceSeq` and `evidenceHead`). Without it, the first record's
   * `evidencePrev` is taken as given unless its `evidenceSeq` is 1.
   */
  readonly after?: { readonly evidenceSeq: number; readonly hash: Digest };
}

/**
 * Why {@link verifyEvidenceChain} refused a record.
 *
 * @since v2.0 (Phase 19)
 */
export type EvidenceChainProblem =
  | 'shape'
  | 'evidence_seq'
  | 'evidence_prev'
  | 'seq_order'
  | 'checkpoint'
  | 'setting'
  | 'hash'
  | 'tag'
  | 'weaker_method'
  | 'retired_key';

/**
 * Outcome of {@link verifyEvidenceChain}. On failure, `index` is the
 * position of the first refused record in the input, and `message` says what
 * is wrong without quoting the record.
 *
 * @since v2.0 (Phase 19)
 */
export type EvidenceChainResult =
  | {
      readonly ok: true;
      /** Records checked. */
      readonly records: number;
      /** The last record's position and hash, to continue with `after`; null when none was given. */
      readonly last: { readonly evidenceSeq: number; readonly hash: Digest } | null;
      /** The setting after the last record. */
      readonly setting: HashSetting;
    }
  | {
      readonly ok: false;
      readonly index: number;
      readonly evidenceSeq: number | null;
      readonly problem: EvidenceChainProblem;
      readonly message: string;
    };

/**
 * Verifies a sequence of evidence records, as a sink received them, on their
 * own (ADR-001 §4.4, red team RT-02): each record's §3 shape (every §3.1
 * field with its type; a caller record's own fields and `ToolRef`; a gate
 * record's phase field and no caller fields), `evidenceSeq` contiguous, each
 * `evidencePrev` the previous record's `hash`, journal `seq`s increasing, each
 * `hash` recomputed under the setting for its record, every tag matching that
 * setting, and switches one-way (no weaker method, no retired key ID made
 * active again). Deleting, reordering or editing any record is detected.
 *
 * A record of a phase this version doesn't know (1 to 32 characters of
 * `[a-z_]`) is a later version's: its §3.1 fields, its place in the chain and
 * the hash over the whole record are checked the same way, and a phase written
 * any other way is refused. What this can't see: whether such a record's other
 * fields make sense, or were made with the right key. The result doesn't count
 * them: a caller counts the records `isKnownEvidenceRecord` says no to.
 *
 * Never throws for bad records; throws a `TypeError` for invalid options.
 *
 * @since v2.0 (Phase 19)
 */
export function verifyEvidenceChain(records: Iterable<unknown>, options: EvidenceChainOptions): EvidenceChainResult {
  if (!isHashSetting(options?.setting)) {
    throw new TypeError('MCPack: verifyEvidenceChain needs { setting }: a hash setting { alg, contentKeyId, principalKeyId }.');
  }
  const after = options.after;
  if (after !== undefined && (!Number.isSafeInteger(after.evidenceSeq) || after.evidenceSeq < 1 || parseDigest(after.hash) === null)) {
    throw new TypeError('MCPack: verifyEvidenceChain: after must be { evidenceSeq, hash } of an evidence record.');
  }
  let setting: HashSetting = options.setting;
  let previous: { evidenceSeq: number; hash: Digest } | null = after ?? null;
  let lastSeq = 0;
  let retiredContent = new Set<string>();
  let retiredPrincipal = new Set<string>();
  let index = 0;
  for (const raw of records) {
    const shaped = checkRecordShape({ v: 0, kind: 'evidence', record: raw }, 'reader');
    if (!shaped.ok) {
      const evidenceSeq = (raw as { evidenceSeq?: unknown } | null)?.evidenceSeq;
      return { ok: false, index, evidenceSeq: typeof evidenceSeq === 'number' ? evidenceSeq : null, problem: 'shape', message: `record ${index}: ${shaped.detail}.` };
    }
    const r = raw as ChainedEvidence & Readonly<Record<string, unknown>>;
    const fail = (problem: EvidenceChainProblem, what: string): EvidenceChainResult => ({
      ok: false,
      index,
      evidenceSeq: r.evidenceSeq,
      problem,
      message: `evidence record ${r.evidenceSeq} (input ${index}) ${what}.`,
    });

    // Position in the evidence chain.
    if (previous !== null) {
      if (r.evidenceSeq !== previous.evidenceSeq + 1) return fail('evidence_seq', `follows evidence record ${previous.evidenceSeq}: a record is missing or out of order`);
      if (r.evidencePrev !== previous.hash) return fail('evidence_prev', `has an evidencePrev that isn't the hash of evidence record ${previous.evidenceSeq}`);
    } else if (r.evidenceSeq === 1 && (r.evidencePrev !== zeroDigest(setting.alg) || r.prev !== zeroDigest(setting.alg) || r.seq !== 1)) {
      return fail('evidence_prev', "is the deployment's first record but doesn't start both chains at seq 1 with the all-zero digest");
    }
    if (r.seq <= lastSeq) return fail('seq_order', `has journal seq ${r.seq}, not after the previous record's ${lastSeq}`);

    // Checkpoints: the first record states the setting; a restatement repeats it.
    let reason: CheckpointReason | null = null;
    if (r.phase === 'checkpoint') {
      reason = r['reason'] as CheckpointReason;
      if ((reason === 'first') !== (r.evidenceSeq === 1)) return fail('checkpoint', "is a 'first' checkpoint away from evidenceSeq 1, or evidenceSeq 1 without one");
      if (reason !== 'switch' && !sameSetting(r['nextHash'] as HashSetting, setting)) {
        return fail('setting', `restates a hash setting other than the one in force (${setting.alg} ${setting.contentKeyId}/${setting.principalKeyId})`);
      }
    } else if (r.evidenceSeq === 1) {
      return fail('checkpoint', "is evidenceSeq 1 but not the deployment's first checkpoint");
    }

    // The record's hash and its tags, under the setting for it.
    let hash: Digest;
    try {
      hash = recordHash({ v: 0, kind: 'evidence', record: r } as EvidenceEnvelope, setting.alg);
    } catch {
      return fail('hash', 'holds a value canonical JSON refuses');
    }
    if (hash !== r.hash) return fail('hash', `has a hash that isn't the hash of its contents under ${setting.alg}`);
    const field = evidenceTagMismatch(r, setting);
    if (field !== null) return fail('tag', `has a hash tag (${field}) that the hash setting for it doesn't allow`);

    // A switch moves the setting from the next record on, one way only.
    if (reason === 'switch') {
      const next = r['nextHash'] as HashSetting;
      if (methodRank(next.alg) < methodRank(setting.alg)) return fail('weaker_method', `switches to a weaker hash method (${setting.alg} to ${next.alg})`);
      if (next.contentKeyId !== setting.contentKeyId && retiredContent.has(next.contentKeyId)) {
        return fail('retired_key', `reuses the retired content key ID "${next.contentKeyId}"`);
      }
      if (next.principalKeyId !== setting.principalKeyId && retiredPrincipal.has(next.principalKeyId)) {
        return fail('retired_key', `reuses the retired principal key ID "${next.principalKeyId}"`);
      }
      if (next.contentKeyId !== setting.contentKeyId) retiredContent = new Set([...retiredContent, setting.contentKeyId]);
      if (next.principalKeyId !== setting.principalKeyId) retiredPrincipal = new Set([...retiredPrincipal, setting.principalKeyId]);
      setting = next;
    }
    previous = { evidenceSeq: r.evidenceSeq, hash: r.hash };
    lastSeq = r.seq;
    index += 1;
  }
  return { ok: true, records: index, last: index === 0 ? null : previous, setting };
}

/**
 * Verifies a whole journal file without changing it (19-10's `mcpack
 * journal verify`): framing, checksums, both chains, the setting history,
 * every tag and the header times, streaming. Reports a torn tail recovery
 * would repair, or the damage that refuses startup with its discard list,
 * digest and the §11.1 message. **[INTERNAL]**
 *
 * @since v2.0 (Phase 19)
 */
export async function verifyJournal(
  journalPath: string,
  options: { readonly fileOps?: FileOps; readonly chainOptions?: ChainOptions } = {},
): Promise<JournalReport> {
  return inspectJournal(journalPath, options.fileOps ?? createFileOps(), { chainOptions: options.chainOptions });
}
