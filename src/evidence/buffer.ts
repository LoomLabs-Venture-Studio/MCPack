/**
 * The evidence buffer and decision D9 (REQ-v2-evidence-failure; D9, board
 * 2026-12-05; D-19-25; ADR-001 §4.4 "failed state", §4.6 "reserved space";
 * 19-FORMAT-DRAFT §6.1, §8, §11.2; plan 19-09).
 *
 * **The buffer** is the evidence in the journal the sink hasn't acknowledged:
 * the sum, over every evidence record after the acknowledged `evidenceSeq`,
 * of its canonical JSON's UTF-8 length (exactly the bytes of the line the
 * file sink writes, without the line end). The drain measures each record as
 * it reads it back from the journal ({@link EvidenceBuffer.observe}) and
 * subtracts it once the sink's acknowledgement is recorded
 * ({@link EvidenceBuffer.ack}). Its limit is `evidence.bufferLimitBytes`.
 *
 * **Ordinary batches and the reserve** (D-19-25, ADR-001 §4.6). An ordinary
 * batch starts something: it writes an evidence record that lets a call run
 * or holds it (`authorized`, `held`, and `plan`, `approval` or `dead_letter`
 * with outcome `allow` or `hold`). Everything else uses the reserve: refusals
 * (any caller record with outcome `deny`), what calls already dispatched left
 * behind (`completed`, `uncertain`), gate records (`gap`, `clock`, …) and
 * batches of state alone (the drain's acknowledgement among them). Ordinary
 * batches are refused when
 * - the buffer is within 1 MiB of its limit, or
 * - the journal's filesystem has under 64 MiB free (`statfs`, read at most
 *   once a second), or
 * - the journal is in the failed state (a write or `fsync` failed).
 *
 * So refusal and `gap` records still fit after D9 starts, and D9 never drops
 * a record the journal accepted: the buffer is the journal itself.
 *
 * **Both modes** ({@link EvidenceBuffer.verdict}; 21A-08a, S2): a call that
 * would run or be held gets the generic refusal instead (rules
 * `evidence.buffer_full`, `journal.disk_low`, `journal.failed`), and nothing
 * is reserved or dispatched; the gate counts it in
 * `metrics().decisions.refusedD9`, as it counts its own D9 refusals (carry
 * 12), and `metrics().evidence.atLimit` is true while it lasts. The question
 * is asked first; a batch refused at its commit (D9 began in between) names
 * its cause in its conflict, `evidence_unavailable:<cause>`. The operator log
 * line (§11.2) repeats at most once a minute per cause; a durable wait that
 * timed out (`journal.durable_timeout`, 19-07) logs as "disk too slow". The
 * agent sees only the generic refusal. Nothing is dispatched unrecorded.
 *
 * **The approver API** ({@link guardApprovals}): while ordinary batches are
 * refused, a decision or a dead-letter action is answered
 * `journal_unavailable` (HTTP 503) before anything is read or written, so
 * the hold stays pending.
 *
 * @since v2.0 (Phase 19)
 */
import { JournalFailedError } from '../journal/fileops.js';
import type { MCPackMetrics } from '../metrics.js';
import type { ApprovalQueue } from '../approvals/queue.js';
import { EVIDENCE_PREFIX, OUTBOX_PREFIX } from '../state/records.js';
import type { CommitBatch, CommitOptions, CommitResult, StateStore } from '../state/store.js';
import type { EvidenceProfile } from './profile.js';

/** Ordinary batches are refused within this many bytes of the buffer limit (§6.1, not configurable). @since v2.0 (Phase 19) */
export const RESERVE_BUFFER_BYTES = 1_048_576;

/** Ordinary batches are refused under this much free space on the journal's filesystem (§6.1, not configurable). @since v2.0 (Phase 19) */
export const RESERVE_FREE_BYTES = 67_108_864;

/** `statfs` is read at most this often. @since v2.0 (Phase 19) */
export const STATFS_INTERVAL_MS = 1_000;

/** §11.2: the operator line repeats at most this often per cause. @since v2.0 (Phase 19) */
export const ALERT_INTERVAL_MS = 60_000;

/**
 * Why evidence can't be written (§11.2). `buffer`, `disk` and `failed` refuse
 * ordinary batches while they last; `slow` is one durable wait that timed out.
 *
 * @since v2.0 (Phase 19)
 */
export type D9Cause = 'buffer' | 'disk' | 'failed' | 'slow';

/**
 * The rule a D9 refusal records, by cause (`slow` is 19-07's
 * `journal.durable_timeout`, decided at stage 9). The answer is always the
 * generic refusal. The gate reads these with `D9_RULES` to count D9
 * refusals (carry 12).
 *
 * @since v2.0 (Phase 19)
 */
export const D9_CAUSE_RULES: Readonly<Record<Exclude<D9Cause, 'slow'>, string>> = Object.freeze({
  buffer: 'evidence.buffer_full',
  disk: 'journal.disk_low',
  failed: 'journal.failed',
});

const CAUSE_WORDS: Readonly<Record<D9Cause, string>> = Object.freeze({
  buffer: 'buffer at its limit',
  disk: 'disk nearly full',
  failed: 'journal failed',
  slow: 'disk too slow',
});

/**
 * §11.2's operator line for `cause` **[DOCUMENTED]**.
 *
 * @since v2.0 (Phase 19)
 */
export function d9AlertLine(cause: D9Cause): string {
  return `MCPack: evidence can't be written (${CAUSE_WORDS[cause]}); gated calls are refused.`;
}

/**
 * The start of the conflict a refused ordinary batch answers with: the full
 * conflict names the cause, `evidence_unavailable:buffer`, `:disk` or
 * `:failed` [INTERNAL] (21A-08a; draft 2.7). A committer maps it to the cause's rule.
 */
export const EVIDENCE_UNAVAILABLE = 'evidence_unavailable';

/** The conflict of a batch refused for `cause` (see {@link EVIDENCE_UNAVAILABLE}). */
export const evidenceUnavailable = (cause: Exclude<D9Cause, 'slow'>): string => `${EVIDENCE_UNAVAILABLE}:${cause}`;

/**
 * The rule a plan's or a call hold's commit is refused under for a conflict that means the batch was never written
 * (draft 2.7's table): a D9 cause's rule, or `journal.superseded`. Undefined for any other conflict.
 */
export function neverWrittenRule(conflict: string): string | undefined {
  if (conflict === 'superseded') return 'journal.superseded';
  const prefix = `${EVIDENCE_UNAVAILABLE}:`;
  if (!conflict.startsWith(prefix)) return undefined;
  const cause = conflict.slice(prefix.length);
  return Object.hasOwn(D9_CAUSE_RULES, cause) ? D9_CAUSE_RULES[cause as keyof typeof D9_CAUSE_RULES] : undefined;
}

/**
 * Whether a commit's answer leaves it unknown whether the batch will land (draft 2.7, round 4): a durable wait that
 * timed out (the batch stays queued) or a journal that failed.
 */
export const commitUnresolved = (conflict: string): boolean => conflict === 'durable_timeout' || conflict === 'journal_failed';

/**
 * Whether an approver's decision or action whose commit answered `conflict` is answered `journal_unavailable` (draft 2.7's
 * table, last column): a D9 cause, a newer generation, a durable wait that timed out or a failed journal.
 */
export const decisionUnavailable = (conflict: string): boolean => commitUnresolved(conflict) || neverWrittenRule(conflict) !== undefined;

/** The conflicts that say a batch can't be written as it is: what is in it is wrong or too large, so the same batch gets the same answer. */
const REFUSED_FOR_GOOD = ['record_invalid', 'record_too_large', 'batch_too_large'] as const;
export type RefusedForGood = (typeof REFUSED_FOR_GOOD)[number];
export const refusedForGood = (conflict: string): conflict is RefusedForGood => (REFUSED_FOR_GOOD as readonly string[]).includes(conflict);

/** A store's rejection as a conflict name: the journal's failed state, or any other error. */
export const rejectionConflict = (error: unknown): string => (error instanceof JournalFailedError ? 'journal_failed' : 'error');

/** Phases a call that already ran leaves behind: never ordinary. */
const AFTER_DISPATCH: ReadonlySet<string> = new Set(['completed', 'uncertain']);

/**
 * Whether a batch is ordinary (module comment): it writes an evidence record
 * that lets a call run or holds it.
 *
 * @since v2.0 (Phase 19)
 */
export function isOrdinaryBatch(batch: CommitBatch): boolean {
  for (const key of Object.keys(batch.put)) {
    if (!key.startsWith(EVIDENCE_PREFIX)) continue;
    const record = batch.put[key] as Partial<Record<'outcome' | 'phase', unknown>> | null;
    if (record === null || typeof record !== 'object' || !('outcome' in record)) continue;
    if (record.outcome === 'deny' || AFTER_DISPATCH.has(String(record.phase))) continue;
    return true;
  }
  return false;
}

/** The evidence phases of an approver's decision and of a dead-letter action. */
const DECISION_PHASES: ReadonlySet<string> = new Set(['approval', 'dead_letter']);

/**
 * Whether the generation fence stops a batch (21A-04; draft 1.7 part 3): it
 * is ordinary; or it writes state (any `put` outside `evidence/` and
 * `outbox/`) together with an `approval` or `dead_letter` record, whatever
 * its outcome (every approver decision and dead-letter action that changes a
 * hold, call or plan); or it writes state together with a `plan` record whose
 * outcome is `deny` (a refusal that takes a creation-rate token writes the
 * person's admission record beside it). A refusal that only writes evidence is
 * not fenced, nor are what a run leaves behind, the sweep's expiry or a gate
 * record. Judged when the batch is queued.
 *
 * @since v2.0 (Phase 21)
 */
export function isFencedBatch(batch: CommitBatch): boolean {
  if (isOrdinaryBatch(batch)) return true;
  let writesState = false;
  let decision = false;
  for (const key of Object.keys(batch.put)) {
    if (key.startsWith(OUTBOX_PREFIX)) continue;
    if (!key.startsWith(EVIDENCE_PREFIX)) {
      writesState = true;
      continue;
    }
    const record = batch.put[key] as Partial<Record<'outcome' | 'phase', unknown>> | null;
    if (record === null || typeof record !== 'object') continue;
    if (DECISION_PHASES.has(String(record.phase)) || (record.phase === 'plan' && record.outcome === 'deny')) decision = true;
  }
  return writesState && decision;
}

/**
 * Options of {@link EvidenceBuffer}. Every one but `limitBytes` is internal
 * (tests; `assemble`'s `evidenceIo`).
 *
 * @since v2.0 (Phase 19)
 */
export interface EvidenceBufferOptions {
  /** `evidence.bufferLimitBytes`. */
  readonly limitBytes: number;
  /** Default {@link RESERVE_BUFFER_BYTES}. */
  readonly reserveBytes?: number;
  /** Default {@link RESERVE_FREE_BYTES}. */
  readonly reserveFreeBytes?: number;
  /** Monotonic milliseconds, for pacing `statfs` and the log; default `performance.now`. */
  readonly now?: () => number;
  /** The operator log; default `console.error` (stdout is a stdio server's protocol). */
  readonly log?: (line: string) => void;
}

/**
 * What the journal side gives the buffer when it opens.
 *
 * @since v2.0 (Phase 19)
 */
export interface BufferJournal {
  /** Free bytes on the journal's filesystem (`statfs`: `bavail × bsize`). */
  freeBytes(): Promise<number>;
  /** Acknowledged `evidenceSeq` at startup: the drain's stored position. */
  readonly ackedEvidenceSeq: number;
}

/** What the drain reports for the §8 `evidence` section. */
export interface DrainStatus {
  readonly sinkWrites: number;
  readonly sinkFailures: number;
  readonly lastAckAt: number | null;
}

/**
 * The buffer and D9 for one assembly (module comment).
 *
 * @since v2.0 (Phase 19)
 */
export class EvidenceBuffer {
  readonly limitBytes: number;
  readonly #reserveBytes: number;
  readonly #reserveFreeBytes: number;
  readonly #now: () => number;
  readonly #log: (line: string) => void;

  // The meter: one size per unacknowledged evidence record, from #acked + 1 to #head.
  #acked = 0;
  #head = 0;
  #sizes: number[] = [];
  #sizesStart = 0;
  #bytes = 0;

  // D9's state.
  #journal: BufferJournal | undefined;
  #failed = false;
  #freeBytes: number | undefined;
  #statfsAt = Number.NEGATIVE_INFINITY;
  #statfsBusy = false;
  readonly #alertedAt = new Map<D9Cause, number>();

  // Counts (§8): `gap` records a repaired torn tail wrote at startup.
  #gapRecords = 0;

  /** Called after each commit through {@link EvidenceBuffer.commit} that succeeded (the drain's wake-up). */
  onCommitted: () => void = () => undefined;

  constructor(options: EvidenceBufferOptions) {
    this.limitBytes = options.limitBytes;
    this.#reserveBytes = options.reserveBytes ?? RESERVE_BUFFER_BYTES;
    this.#reserveFreeBytes = options.reserveFreeBytes ?? RESERVE_FREE_BYTES;
    this.#now = options.now ?? (() => performance.now());
    this.#log = options.log ?? ((line) => console.error(line));
  }

  /**
   * The journal opened: the acknowledged position, and the first free-space
   * reading (awaited, so D9 is known before the first call).
   */
  async start(journal: BufferJournal): Promise<void> {
    this.#journal = journal;
    this.#acked = journal.ackedEvidenceSeq;
    this.#head = journal.ackedEvidenceSeq;
    this.#statfsAt = this.#now();
    this.#freeBytes = await journal.freeBytes();
  }

  // ─── The meter ────────────────────────────────────────────────────────────

  /** Unacknowledged evidence bytes (§8 `bufferBytes`). */
  get bytes(): number {
    return this.#bytes;
  }

  /** The highest `evidenceSeq` measured (§8 `headEvidenceSeq`). */
  get headEvidenceSeq(): number {
    return this.#head;
  }

  /** The acknowledged `evidenceSeq` (§8 `ackedThroughEvidenceSeq`). */
  get ackedEvidenceSeq(): number {
    return this.#acked;
  }

  /** One evidence record read back from the journal, in order; a record already measured is ignored. */
  observe(evidenceSeq: number, bytes: number): void {
    if (evidenceSeq <= this.#head) return;
    if (evidenceSeq !== this.#head + 1) throw new Error(`MCPack: internal: evidence ${evidenceSeq} measured after ${this.#head}.`);
    this.#sizes.push(bytes);
    this.#bytes += bytes;
    this.#head = evidenceSeq;
  }

  /** The evidence through `evidenceSeq` can't be read any more: it takes no room, and counting goes on after it. */
  skip(evidenceSeq: number): void {
    // With nothing waiting, the count just starts later: a journal can start millions of records in.
    if (this.#acked === this.#head) this.#acked = this.#head = Math.max(this.#head, evidenceSeq);
    while (this.#head < evidenceSeq) {
      this.#sizes.push(0);
      this.#head += 1;
    }
  }

  /** The sink's acknowledgement through `evidenceSeq` is recorded: those records leave the buffer. Never moves back. */
  ack(evidenceSeq: number): void {
    const through = Math.min(evidenceSeq, this.#head);
    while (this.#acked < through) {
      this.#bytes -= this.#sizes[this.#sizesStart]!;
      this.#sizesStart += 1;
      this.#acked += 1;
    }
    if (this.#sizesStart > 4096 && this.#sizesStart * 2 > this.#sizes.length) {
      this.#sizes = this.#sizes.slice(this.#sizesStart);
      this.#sizesStart = 0;
    }
  }

  // ─── D9's state ───────────────────────────────────────────────────────────

  /** The journal failed (a commit rejected with `JournalFailedError`): sticky until a restart. */
  markFailed(): void {
    this.#failed = true;
  }

  /** Read `statfs` again if the last reading is a second old (never awaited by a call). */
  #refreshFree(): void {
    const journal = this.#journal;
    if (journal === undefined || this.#statfsBusy || this.#now() - this.#statfsAt < STATFS_INTERVAL_MS) return;
    this.#statfsBusy = true;
    this.#statfsAt = this.#now();
    journal
      .freeBytes()
      .then(
        (free) => {
          this.#freeBytes = free;
        },
        // An unreadable filesystem keeps the last reading; a failing disk shows in the journal's writes.
        () => undefined,
      )
      .finally(() => {
        this.#statfsBusy = false;
      });
  }

  /**
   * Why ordinary batches are refused now, or undefined (module comment).
   * Reads `statfs` in the background when the last reading is a second old.
   */
  cause(): Exclude<D9Cause, 'slow'> | undefined {
    this.#refreshFree();
    if (this.#failed) return 'failed';
    if (this.#bytes >= this.limitBytes - this.#reserveBytes) return 'buffer';
    if (this.#freeBytes !== undefined && this.#freeBytes < this.#reserveFreeBytes) return 'disk';
    return undefined;
  }

  /** One of the drain's operator lines, on the same log as D9's. */
  say(line: string): void {
    this.#log(line);
  }

  /** §11.2: the operator line, at most once a minute per cause. */
  alert(cause: D9Cause): void {
    const now = this.#now();
    const last = this.#alertedAt.get(cause);
    if (last !== undefined && now - last < ALERT_INTERVAL_MS) return;
    this.#alertedAt.set(cause, now);
    this.#log(d9AlertLine(cause));
  }

  /**
   * The pipeline's question (`PipelineHooks.journal`; stages.ts): asked once
   * by a call that would run or be held. Undefined: go on. Otherwise the
   * refusal's rule (the gate counts it in `refusedD9`).
   */
  verdict(): { readonly rule: string } | undefined {
    const cause = this.cause();
    if (cause === undefined) return undefined;
    this.alert(cause);
    return { rule: D9_CAUSE_RULES[cause] };
  }

  /**
   * The gate's commit, through D9 (module comment): an ordinary batch is
   * refused while D9 lasts; a durable wait that timed out is logged as "disk
   * too slow"; a `JournalFailedError` marks the failed state. A successful
   * commit wakes the drain.
   */
  commit(store: StateStore, batch: CommitBatch, opts?: CommitOptions): Promise<CommitResult> {
    const cause = this.cause();
    if (cause !== undefined && isOrdinaryBatch(batch)) {
      this.alert(cause);
      return Promise.resolve(Object.freeze({ ok: false as const, conflict: evidenceUnavailable(cause) }));
    }
    return store.commit(batch, opts).then(
      (result) => {
        if (result.ok) this.onCommitted();
        else if (result.conflict === 'durable_timeout') this.alert('slow');
        return result;
      },
      (error: unknown) => {
        if (error instanceof JournalFailedError) {
          this.markFailed();
          this.alert('failed');
        }
        throw error;
      },
    );
  }

  // ─── §8 ───────────────────────────────────────────────────────────────────

  /** §8's `evidence` section, field by field. Checkpoints are 19-13's (0 and null until then). */
  metrics(profile: EvidenceProfile, drain: DrainStatus): NonNullable<MCPackMetrics['evidence']> {
    return {
      profile,
      headEvidenceSeq: this.#head,
      ackedThroughEvidenceSeq: this.#acked,
      bufferBytes: this.#bytes,
      bufferLimitBytes: this.limitBytes,
      atLimit: this.cause() !== undefined,
      sinkWrites: drain.sinkWrites,
      sinkFailures: drain.sinkFailures,
      lastAckAt: drain.lastAckAt,
      checkpoints: 0,
      checkpointFailures: 0,
      lastCheckpointSeq: null,
      gapRecords: this.#gapRecords,
    };
  }

  /** A `gap` record written at startup (a repaired torn tail) counts in §8 `gapRecords`. */
  countStartupGap(): void {
    this.#gapRecords += 1;
  }
}

/** The answer to a decision or action while the journal can't take one (§10, §11.2). */
const JOURNAL_UNAVAILABLE = Object.freeze({ ok: false as const, reason: 'journal_unavailable' as const });

/**
 * The approval queue, through D9 (§11.2): while ordinary batches are refused,
 * `decide` and `act` answer `journal_unavailable` before the queue reads or
 * writes anything, so the hold stays pending; one the store refused (D9
 * started meanwhile, or the journal failed) gets the same answer. So does a
 * durable wait that timed out and a newer generation's fence (21A-08b; draft
 * 2.7's table): the queue and the dead-letter actions answer `journal_unavailable`
 * themselves for every such conflict, the decision unchanged (it may still land,
 * as a run's start batch may; the runner settles that as never sent). Reads pass through.
 *
 * @since v2.0 (Phase 19)
 */
export function guardApprovals(queue: ApprovalQueue, buffer: EvidenceBuffer): ApprovalQueue {
  const guarded = async <T>(run: () => Promise<T>): Promise<T | typeof JOURNAL_UNAVAILABLE> => {
    const cause = buffer.cause();
    if (cause !== undefined) {
      buffer.alert(cause);
      return JOURNAL_UNAVAILABLE;
    }
    try {
      return await run();
    } catch (error: unknown) {
      if (error instanceof JournalFailedError) buffer.markFailed();
      if (buffer.cause() === undefined) throw error;
      return JOURNAL_UNAVAILABLE;
    }
  };
  return Object.freeze({
    list: (approver, filter) => queue.list(approver, filter),
    get: (approver, holdId) => queue.get(approver, holdId),
    decide: (approver, holdId, request) => guarded(() => queue.decide(approver, holdId, request)),
    deadLetters: (operator, filter) => queue.deadLetters(operator, filter),
    deadLetter: (operator, holdId) => queue.deadLetter(operator, holdId),
    act: (operator, holdId, action) => guarded(() => queue.act(operator, holdId, action)),
  } satisfies ApprovalQueue);
}
