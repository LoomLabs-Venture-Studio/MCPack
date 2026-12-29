/**
 * The evidence drain (ADR-001 §4.4 "drain, acknowledgements"; ADR-004
 * decision 7; D-19-24; 19-FORMAT-DRAFT §6.1, §8; plans 19-09, 19-12).
 *
 * - **One sender per deployment** (plan 19-12; ADR-001 §4.7 item 8). With
 *   several copies, sending to the sink and recording the position is the
 *   drain duty's (`src/journal/duties.ts`). Every copy keeps its meter: on
 *   standby it catches up every poll, measures the evidence it reads into its own D9
 *   buffer, and on standby adopts the position the holder recorded, so each
 *   copy's buffer is the deployment's. The holder's position commit carries
 *   the duty's fence; a copy that lost the duty records nothing. When a copy
 *   takes the duty it reads the stored position again and sends from there.
 *   Checkpoints go with the duty (19-13 carry; `src/serve.ts` fences them).
 *
 * - **Position.** The state key `mcpack/sink` **[INTERNAL]** holds
 *   `{ v: 0, evidenceSeq, seq }`: the last evidence record the sink
 *   acknowledged, and its journal `seq` (where reading resumes). It belongs
 *   to the deployment, not to a sink: a newly configured sink starts there.
 *   It is never made up: it says what a sink acknowledged, or it is missing.
 * - **Evidence that is gone** (Phase 22). The numbers after the position may
 *   be in no file: the kept file (`src/journal/compaction.ts`) was moved away
 *   or damaged while it waited, or an accepted truncation cut the position
 *   itself. The drain looks again (another copy may have sent them
 *   meanwhile), names the numbers on stderr ({@link evidenceMissingLine}) and
 *   goes on with the first evidence record there is. Before it sends that
 *   one, it records durably, beside the position, how far it skipped
 *   (`skipped`): later acknowledgements are then never taken for the skipped
 *   evidence's, so a kept file that comes back isn't deleted, and no later
 *   start goes back to it (a sink that holds higher numbers may take them
 *   for replays). An I/O error is not "gone": it is tried again.
 * - **Reading.** Durable records after the position, through the file
 *   store's `readAfter`, in pages; each evidence record is measured into the
 *   buffer (`EvidenceBuffer.observe`) as it is read, so the buffer is known
 *   even while the sink is down. A burst of commits wakes the drain once,
 *   after a short delay (100 ms), off the calls' path; a 1 s poll catches
 *   what no commit announced (records the journal wrote itself).
 * - **On disk first** (Phase 22). A record is sent only once it is known to
 *   be on disk in the journal (`FileStateStore.onDiskSeq`): the read above
 *   returns another copy's batch before that copy's `fsync`, and after a power
 *   cut the sink would hold numbers the journal uses again. When some of what
 *   is to be sent isn't known to be, the drain flushes the journal itself
 *   (`flushRead`), at most once a second and never under the write lock;
 *   between two flushes it sends what is known, or looks again. A failed flush
 *   stops the copy, as the journal writer's does, so nothing is sent until a
 *   restart. The position, the checkpoints and the final drain follow: they
 *   name only what was sent. The final drain doesn't wait for the second.
 * - **Pacing.** The sink is written at most once a second, unless half a
 *   batch (512 KiB) or more is waiting: a sink that `fsync`s (the file sink does) then
 *   rarely shares the disk with the journal's own group commit, which every
 *   call waits for (19-09's latency measurement).
 * - **Sending.** At most 1 MiB of records per `write`, contiguous after the
 *   position, aborted past `sinkTimeoutMs`. A write that throws, rejects,
 *   times out or acknowledges nothing new is a failure and is retried with
 *   backoff (100 ms doubling to 5 s). The acknowledgement never moves back,
 *   and never past the batch's last record. When the file sink refuses a
 *   batch over its numbers ({@link EvidenceNumberError}: the journal's
 *   evidence went back), its text goes to the operator log at once, and not
 *   again until the text changes or the sink has acknowledged something.
 * - **Recording.** The new position is a compare-and-set batch on
 *   `mcpack/sink` (state alone, so the D9 reserve takes it), written with
 *   `durable: false`: it rides the next flush. A crash before it lands only
 *   means a replay, which the sink skips (idempotent by `evidenceSeq`).
 *   Only then do the records leave the buffer (`EvidenceBuffer.ack`).
 * - **After a restart** the drain reads the stored position and sends again
 *   from there.
 * - **Checkpoints** (19-13). When the sink keeps them, each recorded
 *   acknowledgement is handed to the checkpointer
 *   (`src/evidence/checkpoint.ts`), which anchors the last acknowledged
 *   record at most once every `checkpointIntervalMs`, and once more when
 *   the drain stops (a clean shutdown).
 * - **At shutdown** (20-11a; 20-CONTRACTS-DRAFT §5.1 steps 4 to 6). The
 *   final drain ({@link EvidenceDrain.finish}) waits for the running drain
 *   until its deadline, has the journal flushed, fixes the target (the
 *   journal head's `evidenceSeq`), and sends without pacing until the sink
 *   acknowledged it, the deadline passed, or the drain duty is lost: each
 *   position committed durably through the duty's fence before the next
 *   write; a failed write tried again after 100 ms, doubling, never past the
 *   deadline; each write's timeout the smaller of `sinkTimeoutMs` and the
 *   time left. The stop ({@link EvidenceDrain.stop}) then hands the last
 *   acknowledged record to the checkpointer, whose close makes at most one
 *   attempt before the shutdown's end. Every sink write the drain started is
 *   followed until it settles, one that ignored its abort included (20-RV-4):
 *   the stops wait for them, and {@link EvidenceDrain.quiet}, which the drain
 *   duty's release and the sink's close wait on, has no deadline.
 *
 * Nothing here is on a call's path, and a slow or failed sink never blocks a
 * call: the buffer grows, and D9 decides at its limit.
 *
 * @since v2.0 (Phase 19)
 */
import type { EvidenceWireRecord } from '../contracts.js';
import { refusedOnFence } from '../journal/duties.js';
import { KeptFileUnreadableError } from '../journal/compaction.js';
import { JournalFailedError } from '../journal/fileops.js';
import type { JournalRecord } from '../journal/format.js';
import type { CommitBatch, CommitOptions, CommitResult, EvidenceRecord, Versioned } from '../state/store.js';
import type { DrainStatus, EvidenceBuffer } from './buffer.js';
import type { Checkpointer } from './checkpoint.js';
import { EvidenceNumberError } from './file-sink.js';
import type { EvidenceSink } from './sink.js';

/** The drain's position in state **[INTERNAL]**. @since v2.0 (Phase 19) */
export const SINK_POSITION_KEY = 'mcpack/sink';

/** The most record bytes one `write` gets (ADR-001 §4.4). @since v2.0 (Phase 19) */
export const DRAIN_BATCH_BYTES = 1_048_576;

/** Records per `readAfter` page. */
const READ_PAGE = 1_024;

/** After a commit, the drain wakes once this much later: a burst of calls is read in one go, after it. */
const DEFAULT_DELAY_MS = 100;

/** The drain looks for records no commit announced this often. */
const DEFAULT_POLL_MS = 1_000;

/** The sink is written at most this often, unless a full batch waits. */
const DEFAULT_SEND_INTERVAL_MS = 1_000;

/** The drain flushes the journal at most this often. */
const DEFAULT_FLUSH_INTERVAL_MS = 1_000;

/** Backoff after a failed write, read or acknowledgement. */
const DEFAULT_BACKOFF = Object.freeze({ min: 100, max: 5_000 });

/**
 * The final drain's first wait after a failed write (draft §5.1 step 5): it
 * doubles, never past the drain deadline.
 *
 * @since v2.0 (Phase 20)
 */
export const FINAL_DRAIN_BACKOFF_MS = 100;

/** The stored position. @since v2.0 (Phase 19) */
export interface Position {
  readonly evidenceSeq: number;
  readonly seq: number;
}

/** What {@link SINK_POSITION_KEY} holds: what the sink acknowledged, and how far the drain skipped evidence that was gone. */
interface StoredPosition extends Position {
  readonly skipped?: Position;
}

/**
 * What the drain needs of the file store.
 *
 * @since v2.0 (Phase 19)
 */
export interface DrainStore extends FenceStore {
  /**
   * `fresh`: the kept file is looked at again, not taken for what an earlier read found (only a store that has one).
   * Refused once the store stopped: what it lacks then says nothing about what is gone.
   */
  readAfter(seq: number, opts?: { readonly limit?: number; readonly fresh?: boolean }): Promise<readonly JournalRecord[]>;
  commit(batch: CommitBatch, opts?: CommitOptions): Promise<CommitResult>;
  /** The last durable seq. */
  readonly headSeq: number;
  /** Catch up on other copies' batches (plan 19-12: every poll, so the meter is the deployment's). */
  catchUp?(): Promise<void>;
  /** The last seq known to be on disk; without it (a stand-in that has no disk), every record read counts as on disk. */
  readonly onDiskSeq?: number;
  /** Flush the journal as far as this copy has read it, so that {@link onDiskSeq} covers it. */
  flushRead?(): Promise<void>;
}

/**
 * What {@link fenceCurrent} reads: the store's `get`, which with `fresh`
 * catches up on other copies' batches first.
 *
 * @since v2.0 (Phase 19)
 */
export interface FenceStore {
  get<T>(key: string, opts?: { readonly fresh?: boolean }): Promise<Versioned<T> | undefined>;
}

/**
 * Whether a duty's fence is still current (plan 19-12; review I-10): every
 * key it names still has the version it names, read fresh, so another
 * copy's takeover (a newer epoch record) shows even before this copy's duty
 * retry notices it. `fence()` alone only says this copy believes it holds
 * the duty. For what isn't a commit (a commit's `expect` checks the fence
 * itself): adopting a position recorded past this copy's, and an append to
 * a remote checkpoint store.
 *
 * @since v2.0 (Phase 19)
 */
export async function fenceCurrent(store: FenceStore, fence: Readonly<Record<string, number>>): Promise<boolean> {
  for (const [key, version] of Object.entries(fence)) {
    if (((await store.get(key, { fresh: true }))?.version ?? 0) !== version) return false;
  }
  return true;
}

/**
 * The drain duty as the drain sees it (plan 19-12).
 *
 * @since v2.0 (Phase 19)
 */
export interface DrainDuty {
  /** Whether this copy holds the drain duty now. */
  readonly held: boolean;
  /** Whether it also holds the duty's lock (false after a takeover, until the paused holder's lock frees). */
  readonly lockHeld: boolean;
  /** The duty's fence for the position's compare-and-set; null when not held. */
  fence(): Readonly<Record<string, number>> | null;
  /**
   * Told when the position's commit is refused on the fence's key, or a fence read fresh to adopt a position is no
   * longer current (carry 27, D-20-18; `DutyHandle.fenceRefused`): the duty re-reads its epoch record at once.
   */
  fenceRefused?(fence: Readonly<Record<string, number>>): void;
}

/**
 * Options of {@link createEvidenceDrain}. The timings and `beforeAck` are
 * internal (tests).
 *
 * @since v2.0 (Phase 19)
 */
export interface DrainOptions {
  readonly store: DrainStore;
  readonly sink: EvidenceSink;
  readonly buffer: EvidenceBuffer;
  /** `evidence.sinkTimeoutMs`. */
  readonly sinkTimeoutMs: number;
  /** The gate's time (`lastAckAt`). */
  readonly gateNow: () => number;
  readonly delayMs?: number;
  readonly pollMs?: number;
  readonly sendIntervalMs?: number;
  readonly flushIntervalMs?: number;
  readonly backoffMs?: { readonly min: number; readonly max: number };
  /** Internal (tests, SK-1): runs after the sink acknowledged, before the position is recorded. */
  readonly beforeAck?: (evidenceSeq: number) => Promise<void>;
  /**
   * The sink's checkpoints (19-13), when it keeps them: told of each
   * acknowledgement once its position is recorded, and closed by
   * {@link EvidenceDrain.stop} (a clean shutdown's checkpoint).
   */
  readonly checkpoints?: Checkpointer;
  /**
   * The drain duty (plan 19-12). Without it this copy sends (one copy, or
   * tests); with it, only while it holds the duty.
   */
  readonly duty?: DrainDuty;
  /**
   * Sending needs the duty's lock, not only the duty (plan 19-12): for a
   * sink whose files no two processes may append to at once (the reference
   * file sink). A holder that took the duty over from a paused copy keeps
   * measuring and sends once the paused copy's lock frees.
   */
  readonly writeNeedsLock?: boolean;
  /** Called each time this copy starts sending after it didn't (plan 19-12: the reference file sink reads its files again). */
  readonly beforeSending?: () => Promise<void>;
  /**
   * Called before each batch this copy sends, once per send cycle (20-04: the one-time confirmation the duty's
   * holder still owes, tried again with the duty's current fence). Sending goes on whatever it does; it must not throw.
   */
  readonly beforeEachSend?: () => Promise<void>;
}

/**
 * The drain of one copy (module comment).
 *
 * @since v2.0 (Phase 19)
 */
export interface EvidenceDrain {
  /**
   * Take the stored position, and measure every evidence record after it up
   * to the journal's head; then run. `position` is the one the caller read
   * and gave the buffer (`EvidenceBuffer.start`): one read for both, so they
   * agree even when another copy's drain acknowledges in between (it is
   * adopted later, like any other). Without it, the drain reads it itself.
   */
  start(position?: Position): Promise<void>;
  /** New durable records may be in the journal (a commit succeeded). */
  notify(): void;
  /**
   * 20-11a (draft §5.1 steps 4 and 5): the final drain, at most once (a later
   * call, or one after {@link EvidenceDrain.stop}, resolves the first's
   * outcome). The running drain's timers stop and its work is waited for
   * until `deadline` (`performance.now()`), a write still out then aborted;
   * `flush` runs (the journal's queued batches, `durable: false` ones
   * included); what is new is read, and the journal head's `evidenceSeq` is
   * the target. Then the records through it are sent without pacing until
   * the sink acknowledged the target, `deadline` passed, the drain duty is
   * lost, or the journal failed. Never rejects: a read that fails ends it.
   * Resolves the target and the position's `evidenceSeq` then.
   */
  finish(options: { readonly deadline: number; readonly flush?: () => Promise<void> }): Promise<FinalDrain>;
  /**
   * Stop. The final drain's work, when it runs, ends first (20-RV-4: the
   * position of a write the sink acknowledged is committed before the drain
   * stops), until `deadline`. Then timers cleared, a write in flight aborted;
   * resolves once nothing runs, a sink write that ignores its abort included
   * (20-RV-4), or at `deadline` (`performance.now()`; 20-11a); without one,
   * it waits for them. Then the last record the final drain acknowledged
   * goes to the checkpointer, and the checkpointer closes by the same
   * deadline (at most one append). Every call returns the first call's
   * promise.
   */
  stop(options?: { readonly deadline?: number }): Promise<void>;
  /**
   * 20-RV-4: resolves once nothing of the drain runs: no sink write it
   * started (one that ignored its abort included) and, after
   * {@link EvidenceDrain.stop}, neither its work nor the stop. It has no
   * deadline by default: the drain duty's lock is released, and the sink closed,
   * only after it, so §15.1's order holds when the shutdown's bound is spent.
   * 20-RV-10: a duty lost or resigned outside the shutdown gives a `deadline`
   * (steady clock), and the answer says whether the drain was quiet by then.
   */
  quiet(options?: { readonly deadline?: number }): Promise<boolean>;
  /** This copy took the drain duty (plan 19-12): read the stored position again and send from there. */
  dutyStarted(): Promise<void>;
  /**
   * It lost or gave up the duty: a write in flight aborted, the window dropped; resolves once nothing sends, a sink
   * write that ignores its abort included (20-RV-4). 20-RV-10: until `deadline` (steady clock; none: for ever); the
   * answer is false when a write was still running then.
   */
  dutyStopped(options?: { readonly deadline?: number }): Promise<boolean>;
  status(): DrainStatus & { readonly position: Position };
}

/**
 * What the final drain did ({@link EvidenceDrain.finish}): its target, and
 * the `evidenceSeq` the sink had acknowledged, as recorded, when it ended.
 *
 * @since v2.0 (Phase 20)
 */
export interface FinalDrain {
  readonly target: number;
  readonly acked: number;
}

/** A record's seq, whatever its kind. */
function seqOf(record: JournalRecord): number {
  return record.kind === 'evidence' ? record.record.seq : record.seq;
}

/** What the buffer counts for one record: its canonical JSON (the journal's frames are canonical). */
function sizeOf(record: EvidenceWireRecord): number {
  return Buffer.byteLength(JSON.stringify(record), 'utf8');
}

const NO_POSITION: Position = Object.freeze({ evidenceSeq: 0, seq: 0 });

function positionIn(value: unknown): Position {
  const { evidenceSeq, seq } = (typeof value === 'object' && value !== null ? value : NO_POSITION) as Partial<Position>;
  const valid = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  return valid(evidenceSeq) && valid(seq) ? { evidenceSeq, seq } : NO_POSITION;
}

/** The stored value: `{ evidenceSeq: 0, seq: 0 }` where there is no position (or it isn't two whole numbers: everything is sent again, which the sink skips). */
function readStored(entry: Versioned<unknown> | undefined): StoredPosition {
  const skipped = positionIn((entry?.value as Partial<StoredPosition> | undefined)?.skipped);
  return { ...positionIn(entry?.value), ...(skipped.evidenceSeq > 0 ? { skipped } : {}) };
}

/** Where sending goes on: after what the sink acknowledged, or what was skipped after that. */
const reached = ({ skipped, evidenceSeq, seq }: StoredPosition): Position => (skipped !== undefined && skipped.evidenceSeq > evidenceSeq ? skipped : { evidenceSeq, seq });

/**
 * Where the drain goes on from: the stored position, or `{ evidenceSeq: 0,
 * seq: 0 }` when there is none.
 *
 * @since v2.0 (Phase 19)
 */
export function readPosition(entry: Versioned<unknown> | undefined): Position {
  return reached(readStored(entry));
}

/**
 * The operator line when evidence the sink isn't known to have can't be read
 * any more **[DOCUMENTED]**: at each start until the sink has acknowledged
 * something after it.
 *
 * @since v2.0 (Phase 22)
 */
export function evidenceMissingLine(from: number, through: number): string {
  return (
    `MCPack: warning: evidenceSeq ${from === through ? from : `${from} to ${through}`} won't be sent: nothing records that the evidence sink acknowledged it, ` +
    `and it couldn't be read from the journal or from journal.kept (missing, damaged, another journal's, or begun after it). Sending goes on at ` +
    `evidenceSeq ${through + 1}. Check whether the sink has what is before it. See docs/journal.md (Evidence that can't be sent).`
  );
}

/**
 * The operator line when the kept file, which has evidence still to be sent,
 * can't be read while the gate runs **[DOCUMENTED]**: once, until
 * {@link KEPT_FILE_READ_AGAIN_LINE}.
 *
 * @since v2.0 (Phase 22)
 */
export function keptFileUnreadLine(code: string): string {
  return (
    `MCPack: warning: journal.kept can't be read (${code}), and evidence the sink hasn't acknowledged is read from it. Nothing after that evidence is sent ` +
    `until it can be read; the gate tries again every few seconds and says when it goes on. See docs/journal.md (When journal.kept can't be read).`
  );
}

/** The operator line once that read worked again **[DOCUMENTED]**. @since v2.0 (Phase 22) */
export const KEPT_FILE_READ_AGAIN_LINE = 'MCPack: journal.kept can be read again; sending evidence goes on.';

/**
 * Resolves with the write's answer, or rejects past `ms` (the controller is
 * aborted then) or once the controller is aborted (20-11a: a sink that
 * ignores its signal holds no send; the stops still wait for the write
 * itself, 20-RV-4).
 */
function withTimeout<T>(run: Promise<T>, ms: number, controller: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let aborted: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => {
    aborted = () => reject(new Error('MCPack: the evidence sink write was aborted.'));
    if (controller.signal.aborted) aborted();
    else controller.signal.addEventListener('abort', aborted, { once: true });
    timer = setTimeout(() => controller.abort(new Error('MCPack: the evidence sink timed out.')), ms);
  });
  return Promise.race([run, timeout]).finally(() => {
    clearTimeout(timer);
    controller.signal.removeEventListener('abort', aborted!);
  });
}

/** The longest delay `setTimeout` keeps (2^31 − 1 ms); past it, Node fires after 1 ms (`TimeoutOverflowWarning`). */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Whether `work` settles by `deadline` (`performance.now()`); never rejects.
 * An infinite deadline sets no timer and waits for `work` (20-RV-4: Node
 * would fire a timer of `Infinity` after 1 ms), as the checkpointer does.
 */
function settlesBy(work: Promise<unknown>, deadline: number): Promise<boolean> {
  const settled = work.then(
    () => true,
    () => true,
  );
  if (deadline === Number.POSITIVE_INFINITY) return settled;
  const left = deadline - performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), left > 0 ? Math.min(left, MAX_TIMER_MS) : 0);
    timer.unref();
  });
  return Promise.race([settled, expired]).finally(() => clearTimeout(timer));
}

/** Waits `ms` (unref'd: the shutdown's own bound keeps the process alive). */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

/**
 * Create the drain (module comment). Nothing is read until
 * {@link EvidenceDrain.start}.
 *
 * @since v2.0 (Phase 19)
 */
export function createEvidenceDrain(options: DrainOptions): EvidenceDrain {
  const { store, sink, buffer } = options;
  const delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const sendIntervalMs = options.sendIntervalMs ?? DEFAULT_SEND_INTERVAL_MS;
  const flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  const backoff = options.backoffMs ?? DEFAULT_BACKOFF;

  let position: Position = { evidenceSeq: 0, seq: 0 };
  /** The last journal seq read and measured. */
  let cursor = 0;
  /** Records right after the position, contiguous, at most {@link DRAIN_BATCH_BYTES}, with their sizes. */
  let window: EvidenceWireRecord[] = [];
  const windowSizes: number[] = [];
  let windowBytes = 0;
  /** Measured records past the window, read again from the journal once the window is acknowledged. */
  let beyond = false;

  let stopped = false;
  /** 20-11a: the final drain began; the running drain sends no more, and its timers stay off. */
  let final = false;
  let finishing: Promise<FinalDrain> | undefined;
  let stopping: Promise<void> | undefined;
  /** The last record the final drain acknowledged, for the checkpointer at the stop (one attempt, then). */
  let pendingAnchor: EvidenceRecord | undefined;
  /** The journal failed under a commit of the position (the final drain ends: nothing more can be recorded). */
  let journalFailed = false;
  let running: Promise<void> | undefined;
  let again = false;
  let wake: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryAfter = 0;
  let paced: ReturnType<typeof setTimeout> | undefined;
  let sentAt = Number.NEGATIVE_INFINITY;
  let flushedAt = Number.NEGATIVE_INFINITY;
  let wait = backoff.min;
  let inFlight: AbortController | undefined;
  /** Ends the wait for the journal's flush, while one is waited for. */
  let leaveFlush: (() => void) | undefined;
  /** Give up the sink write and the flush in flight: neither has a bound of its own that a stop could wait for. */
  const interrupt = (why: string): void => {
    inFlight?.abort(new Error(`MCPack: ${why}`));
    leaveFlush?.();
  };
  /**
   * 20-RV-4: every sink write this drain started that hasn't settled, one that ignored its abort included (the drain
   * stops waiting for a write once it aborts it, the sink may not). The stop and the duty's stop wait for them, so no
   * write outlives the drain duty's lock or runs under the sink's close.
   */
  const writes = new Set<Promise<void>>();
  const counts = { sinkWrites: 0, sinkFailures: 0, lastAckAt: null as number | null };

  /** The sink's refusal over its numbers that the operator log has: said again only when it changes, or after an acknowledgement. */
  let refusalSaid: string | undefined;

  /** Follow a write until it settles, whatever the drain stopped waiting for. */
  const track = (writing: unknown): void => {
    const settled = Promise.resolve(writing).then(
      () => undefined,
      () => undefined,
    );
    writes.add(settled);
    void settled.then(() => writes.delete(settled));
  };

  /** Resolves once every write this drain started has settled. */
  const writesSettled = async (): Promise<void> => {
    while (writes.size > 0) await Promise.all(writes);
  };

  /** Whether this copy sends (plan 19-12): always without a duty, else while it holds it. */
  const sending = (): boolean =>
    options.duty === undefined || (options.duty.held && (options.writeNeedsLock !== true || options.duty.lockHeld));
  /** Whether this copy sent since it last stopped sending: the first send after a pause calls `beforeSending`. */
  let wasSending = false;

  const keep = (record: EvidenceWireRecord, bytes: number): void => {
    if (!sending()) {
      // On standby the window stays empty; the holder fills its own, and this copy refills when it takes the duty.
      beyond = true;
      return;
    }
    if (!beyond && record.evidenceSeq === position.evidenceSeq + window.length + 1 && windowBytes + bytes <= DRAIN_BATCH_BYTES) {
      window.push(record);
      windowSizes.push(bytes);
      windowBytes += bytes;
    } else {
      beyond = true;
    }
  };

  /** The highest `evidenceSeq` an {@link evidenceMissingLine} named: each is named once. */
  let named = 0;
  const nameMissing = (from: number, through: number): void => {
    if (through <= named) return;
    named = through;
    buffer.say(evidenceMissingLine(from, through));
  };
  /** How far evidence was skipped, until that is recorded: nothing after it is sent before. */
  let skipping: Position | undefined;

  /**
   * After the evidence record `after`, at `seq`, the next one read was `next`, not `after + 1`. Whether what is between
   * them is gone, looked at again from there, the kept file included: another copy may have sent it since (the kept
   * file then goes too), or a compaction or the operator put another file there.
   */
  const isGone = async (seq: number, after: number, next: number): Promise<boolean> => {
    await store.catchUp?.();
    if (readPosition(await store.get(SINK_POSITION_KEY)).evidenceSeq >= next - 1) return false;
    for (let from = seq; ; ) {
      const records = await store.readAfter(from, { limit: READ_PAGE, fresh: from === seq });
      const found = records.find((r) => r.kind === 'evidence' && (r.record as unknown as EvidenceWireRecord).evidenceSeq > after);
      if (found !== undefined) return (found as unknown as { record: EvidenceWireRecord }).record.evidenceSeq === next;
      if (records.length < READ_PAGE) return false;
      from = seqOf(records[records.length - 1]!);
    }
  };

  /** The seq of the last evidence record measured, where a second look starts. */
  let measuredAt = 0;

  /** Read what is new after the cursor, measuring each evidence record. */
  const readNew = async (): Promise<void> => {
    for (;;) {
      const records = await store.readAfter(cursor, { limit: READ_PAGE });
      for (const record of records) {
        cursor = seqOf(record);
        if (record.kind !== 'evidence') continue;
        const evidence = record.record as unknown as EvidenceWireRecord;
        const head = buffer.headEvidenceSeq;
        if (evidence.evidenceSeq <= head) continue;
        if (evidence.evidenceSeq > head + 1) {
          // Until that is settled, this record isn't read: a look that fails is made again from before it.
          cursor = measuredAt;
          if (await isGone(measuredAt, head, evidence.evidenceSeq)) nameMissing(head + 1, evidence.evidenceSeq - 1);
          // It is there after all: read from before it again.
          else if (readPosition(await store.get(SINK_POSITION_KEY)).evidenceSeq < evidence.evidenceSeq - 1) return readNew();
          cursor = seqOf(record);
          buffer.skip(evidence.evidenceSeq - 1);
        }
        const bytes = sizeOf(evidence);
        buffer.observe(evidence.evidenceSeq, bytes);
        measuredAt = cursor;
        keep(evidence, bytes);
      }
      if (records.length < READ_PAGE || stopped) return;
      // A long read yields between pages, so calls keep their turn on the event loop.
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  /** Fill an empty window from the journal: the records after the position, up to 1 MiB. */
  const refill = async (): Promise<void> => {
    beyond = false;
    let from = position.seq;
    for (;;) {
      const records = await store.readAfter(from, { limit: READ_PAGE });
      for (const record of records) {
        from = seqOf(record);
        if (record.kind !== 'evidence') continue;
        const evidence = record.record as unknown as EvidenceWireRecord;
        if (evidence.evidenceSeq <= position.evidenceSeq) continue;
        if (evidence.evidenceSeq > buffer.headEvidenceSeq) return;
        if (window.length === 0 && evidence.evidenceSeq > position.evidenceSeq + 1) {
          if (!(await isGone(position.seq, position.evidenceSeq, evidence.evidenceSeq))) {
            await adopt();
            beyond = true;
            return;
          }
          nameMissing(position.evidenceSeq + 1, evidence.evidenceSeq - 1);
          position = skipping = { evidenceSeq: evidence.evidenceSeq - 1, seq: evidence.seq - 1 };
          buffer.ack(position.evidenceSeq);
        }
        keep(evidence, sizeOf(evidence));
        if (beyond) return;
      }
      if (records.length < READ_PAGE || from >= cursor) return;
    }
  };

  /** The read that last failed on the kept file, once that was said. */
  let unread: (() => Promise<void>) | undefined;
  /** Runs `read` ({@link readNew} or {@link refill}); says once that the kept file can't be read, and once that it can again. */
  const reading = async (read: () => Promise<void>): Promise<void> => {
    try {
      await read();
    } catch (error: unknown) {
      if (error instanceof KeptFileUnreadableError && unread === undefined && sending() && !stopped && !final) {
        unread = read;
        buffer.say(keptFileUnreadLine(error.code));
      }
      throw error;
    }
    if (unread !== read) return;
    unread = undefined;
    buffer.say(KEPT_FILE_READ_AGAIN_LINE);
  };

  const failed = (): void => {
    if (final) return;
    retryAfter = performance.now() + wait;
    clearTimeout(retry);
    retry = setTimeout(() => {
      retry = undefined;
      void pump();
    }, wait);
    retry.unref();
    wait = Math.min(wait * 2, backoff.max);
  };

  /**
   * Record the new position, or without one how far evidence was skipped (compare-and-set); false to try again later.
   * A position rides the next flush, but the final drain's is durable (20-11a): on disk before the next write, and
   * before the drain duty is released.
   */
  const record = async (acknowledged: Position | undefined, durable: boolean): Promise<boolean> => {
    try {
      // The duty's fence (plan 19-12): a copy that lost the duty records nothing, and adopts nothing either.
      const fence = options.duty === undefined ? {} : options.duty.fence();
      if (fence === null) return false;
      const current = await store.get(SINK_POSITION_KEY);
      const stored = readStored(current);
      const next: StoredPosition = { ...stored, ...acknowledged, ...(skipping === undefined ? {} : { skipped: skipping }) };
      // A position at or past this one is already there (a late landing): adopt it, and anchor it (the checkpoints),
      // only while this copy is still the duty's holder (review I-10). No commit checks the fence here, so it is read.
      if (reached(stored).evidenceSeq >= reached(next).evidenceSeq) {
        const still = await fenceCurrent(store, fence);
        if (!still) options.duty?.fenceRefused?.(fence);
        return still;
      }
      const result = await store.commit(
        { expect: { ...fence, [SINK_POSITION_KEY]: current?.version ?? 0 }, put: { [SINK_POSITION_KEY]: { v: 0, ...next } } },
        durable ? {} : { durable: false },
      );
      if (refusedOnFence(fence, result)) options.duty?.fenceRefused?.(fence);
      return result.ok;
    } catch (error: unknown) {
      if (error instanceof JournalFailedError) {
        buffer.markFailed();
        journalFailed = true;
      }
      return false;
    }
  };

  /** Try to send again in `ms`, unless a try is due already. */
  const sendIn = (ms: number): void => {
    if (paced !== undefined) return;
    paced = setTimeout(() => {
      paced = undefined;
      void pump();
    }, ms);
    paced.unref();
  };

  /**
   * How many of the window's records, from its start, are known to be on disk (module comment), after a flush of the
   * journal when that isn't all of them and one is due: at most one every {@link flushIntervalMs}, or, with `deadline`
   * (the final drain), at once.
   */
  const onDisk = async (deadline?: number): Promise<number> => {
    const known = (): number => {
      const beyondDisk = window.findIndex((r) => r.seq > (store.onDiskSeq ?? Number.POSITIVE_INFINITY));
      return beyondDisk < 0 ? window.length : beyondDisk;
    };
    if (known() === window.length || store.flushRead === undefined) return known();
    const due = deadline === undefined ? flushedAt + flushIntervalMs - performance.now() : 0;
    if (due <= 0) {
      flushedAt = performance.now();
      const flushing = store.flushRead();
      const left = new Promise<boolean>((resolve) => (leaveFlush = () => resolve(false)));
      const ended = await Promise.race([settlesBy(flushing, deadline ?? Number.POSITIVE_INFINITY), left]);
      leaveFlush = undefined;
      if (!ended) return 0;
      await flushing;
    } else if (known() === 0) {
      // This copy's own next flush may cover it before then.
      sendIn(Math.min(due, delayMs));
    }
    return known();
  };

  /**
   * Send the window once; true when it moved the position. With `deadline` (the final drain, 20-11a): no pacing
   * or backoff here (the final drain waits itself), and the write's timeout is the smaller of `sinkTimeoutMs` and
   * the time left.
   */
  const send = async (deadline?: number): Promise<boolean> => {
    if (!sending()) {
      wasSending = false;
      return false;
    }
    if (!wasSending) {
      // Set only once it succeeded (carry 22, R-4): a reopen that fails is tried again before the next send.
      await options.beforeSending?.();
      wasSending = true;
    }
    // The backoff holds for a read that failed as for a write.
    if (deadline === undefined && performance.now() < retryAfter) return false;
    if (window.length === 0 && (beyond || deadline !== undefined)) {
      await reading(refill).catch((error: unknown) => {
        // There is still something to send: the next tries read it again, whether or not new evidence comes.
        beyond = true;
        throw error;
      });
    }
    if (window.length === 0) return false;
    if (deadline === undefined) {
      // Pacing: half a batch or more goes at once; less waits until a second has passed since the last write.
      const full = beyond || windowBytes >= DRAIN_BATCH_BYTES / 2;
      const remaining = sentAt + sendIntervalMs - performance.now();
      if (!full && remaining > 0) {
        sendIn(remaining);
        return false;
      }
    }
    if (options.beforeEachSend !== undefined) {
      await options.beforeEachSend();
      if (stopped || !sending()) return false;
    }
    if (skipping !== undefined) {
      // On disk before the sink can hold anything after it (module comment).
      if (!(await record(undefined, true))) {
        if (!stopped) failed();
        return false;
      }
      skipping = undefined;
      if (stopped || !sending()) return false;
    }
    const sendable = await onDisk(deadline);
    if (sendable === 0 || !sending()) return false;
    const timeoutMs = deadline === undefined ? options.sinkTimeoutMs : Math.min(options.sinkTimeoutMs, deadline - performance.now());
    // Nothing is sent once the drain stopped (a refill, a reopen or a flush may have run across the stop).
    if (timeoutMs <= 0 || stopped) return false;
    sentAt = performance.now();
    const batch = window.slice(0, sendable);
    const last = batch[batch.length - 1]!;
    const controller = new AbortController();
    inFlight = controller;
    let acked: unknown;
    try {
      const writing = sink.write(batch, controller.signal);
      track(writing);
      acked = (await withTimeout(writing, timeoutMs, controller))?.ackedThroughSeq;
    } catch (error: unknown) {
      acked = undefined;
      if (error instanceof EvidenceNumberError && error.message !== refusalSaid) {
        refusalSaid = error.message;
        buffer.say(error.message);
      }
    } finally {
      inFlight = undefined;
    }
    // 20-RV-4: an acknowledgement the final drain got is recorded even when the stop came meanwhile (§15.1 step 5:
    // "committed ... before it sends again or stops"); the running drain's isn't, once stopped.
    if ((stopped && !final) || !sending()) return false;
    // Never back, never past what was sent.
    const through = typeof acked === 'number' && Number.isSafeInteger(acked) ? Math.min(acked, last.evidenceSeq) : position.evidenceSeq;
    if (through <= position.evidenceSeq) {
      counts.sinkFailures += 1;
      failed();
      return false;
    }
    counts.sinkWrites += 1;
    refusalSaid = undefined;
    // The checkpointer reads the base fields only, which a record of any phase has.
    const acknowledged = batch[through - position.evidenceSeq - 1]! as EvidenceRecord;
    const next: Position = { evidenceSeq: through, seq: acknowledged.seq };
    await options.beforeAck?.(through);
    if ((stopped && !final) || !(await record(next, final))) {
      if (!stopped) failed();
      return false;
    }
    const sent = through - position.evidenceSeq;
    window = window.slice(sent);
    for (const bytes of windowSizes.splice(0, sent)) windowBytes -= bytes;
    position = next;
    buffer.ack(through);
    // 19-13: acknowledged evidence may be anchored now (at most once a checkpoint interval). The final drain's is
    // anchored at the stop (20-11a: one attempt, step 6).
    if (final) pendingAnchor = acknowledged;
    else options.checkpoints?.acked(acknowledged);
    counts.lastAckAt = options.gateNow();
    wait = backoff.min;
    retryAfter = 0;
    return true;
  };

  /**
   * On standby (plan 19-12): the position the drain duty's holder recorded,
   * as this copy's view has it; its records leave this copy's buffer.
   */
  const adopt = async (): Promise<void> => {
    const stored = readPosition(await store.get(SINK_POSITION_KEY));
    if (stored.evidenceSeq <= position.evidenceSeq) return;
    position = stored;
    buffer.ack(stored.evidenceSeq);
  };

  /** Read, then send while there is something to send; one run at a time. */
  const pump = (): Promise<void> => {
    if (running !== undefined) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          again = false;
          await reading(readNew);
          if (!sending()) await adopt();
          while (!stopped && !final && (await send())) {
            // Keep sending while the sink keeps up.
          }
        } while (again && !stopped && !final);
      } catch (error: unknown) {
        // A read failed (the journal failed or closed): try again later.
        if (error instanceof JournalFailedError) buffer.markFailed();
        if (!stopped) failed();
      } finally {
        running = undefined;
      }
    })();
    return running;
  };

  /** Stop the running drain's timers: the final drain and the stop send on their own (20-11a). */
  const clearTimers = (): void => {
    clearTimeout(wake);
    clearTimeout(retry);
    clearTimeout(paced);
    clearInterval(poll);
    wake = undefined;
    retry = undefined;
    paced = undefined;
    poll = undefined;
  };

  /** The final drain (draft §5.1 steps 4 and 5; {@link EvidenceDrain.finish}). */
  const finalDrain = async (deadline: number, flush: (() => Promise<void>) | undefined): Promise<FinalDrain> => {
    final = true;
    clearTimers();
    // The running drain's work first, until the deadline: a write or flush still out then is given up, and no time is left.
    if (running !== undefined && !(await settlesBy(running, deadline))) {
      interrupt('the evidence drain stopped at its shutdown deadline.');
      await settlesBy(running, Number.POSITIVE_INFINITY);
      return { target: Math.max(buffer.headEvidenceSeq, position.evidenceSeq), acked: position.evidenceSeq };
    }
    let target = position.evidenceSeq;
    const work = (async (): Promise<void> => {
      try {
        // Step 3's flush (the caller's), then step 4: what this copy and the others wrote is read, so the buffer's
        // head is the journal head's evidenceSeq.
        await flush?.();
        await store.catchUp?.();
        await readNew();
        target = Math.max(buffer.headEvidenceSeq, position.evidenceSeq);
        // Step 5: no pacing; 100 ms after a failure, doubling, never past the deadline.
        let waitMs = FINAL_DRAIN_BACKOFF_MS;
        while (!stopped && position.evidenceSeq < target && sending() && !journalFailed && performance.now() < deadline) {
          if (await send(deadline)) {
            waitMs = FINAL_DRAIN_BACKOFF_MS;
            continue;
          }
          // A wait that would reach the deadline leaves no time for another write.
          if (stopped || !sending() || journalFailed || waitMs >= deadline - performance.now()) break;
          await sleep(waitMs);
          waitMs *= 2;
        }
      } catch (error: unknown) {
        // A read failed (the journal failed or closed): the next holder sends what is left.
        if (error instanceof JournalFailedError) buffer.markFailed();
      }
    })();
    // A duty lost meanwhile (`dutyStopped`) and the stop wait for it, as for the running drain.
    running = work;
    try {
      await work;
    } finally {
      if (running === work) running = undefined;
    }
    return { target, acked: position.evidenceSeq };
  };

  return {
    async start(given?: Position): Promise<void> {
      const stored = readStored(await store.get(SINK_POSITION_KEY));
      position = given ?? reached(stored);
      // Skipped by an earlier start, and nothing acknowledged after it yet: said again.
      if (stored.skipped !== undefined && stored.skipped.evidenceSeq > stored.evidenceSeq) nameMissing(stored.evidenceSeq + 1, stored.skipped.evidenceSeq);
      cursor = measuredAt = position.seq;
      await readNew();
      poll = setInterval(() => {
        buffer.cause();
        // Several copies (plan 19-12): on standby, catch up first, so what other copies wrote and acknowledged is
        // measured and adopted. A sender catches up through its own writes and its duty's retry (every 5 s), so a
        // lone copy's flushes never wait on a catch-up from here.
        void (sending() ? Promise.resolve() : (store.catchUp?.() ?? Promise.resolve()))
          .catch(() => undefined)
          .then(() => {
            if (store.headSeq > cursor || window.length > 0 || beyond || !sending()) void pump();
          });
      }, pollMs);
      poll.unref();
      void pump();
    },
    notify(): void {
      if (wake !== undefined || stopped || final) return;
      wake = setTimeout(() => {
        wake = undefined;
        void pump();
      }, delayMs);
      wake.unref();
    },
    finish({ deadline, flush }): Promise<FinalDrain> {
      if (stopped && finishing === undefined) return Promise.resolve({ target: position.evidenceSeq, acked: position.evidenceSeq });
      finishing ??= finalDrain(deadline, flush);
      return finishing;
    },
    stop(stopOptions: { readonly deadline?: number } = {}): Promise<void> {
      stopping ??= (async () => {
        const deadline = stopOptions.deadline ?? Number.POSITIVE_INFINITY;
        // 20-RV-4 (§15.1 step 5): the final drain ends on its own deadline, and commits the position of a write the
        // sink acknowledged before it; `stopped` would cut that commit short, so it is set once the final drain ended.
        if (finishing !== undefined) await settlesBy(finishing, deadline);
        stopped = true;
        clearTimers();
        interrupt('the evidence drain stopped.');
        // Its work, and every sink write it started, one that ignores its abort included (20-RV-4), until the deadline.
        await settlesBy(Promise.all([running, writesSettled()]), deadline);
        // 19-13: a clean shutdown anchors the last acknowledged evidence; 20-11a: the final drain's, at most once.
        if (pendingAnchor !== undefined) options.checkpoints?.acked(pendingAnchor);
        pendingAnchor = undefined;
        await options.checkpoints?.close(stopOptions.deadline === undefined ? undefined : { deadline: stopOptions.deadline });
      })();
      return stopping;
    },
    quiet({ deadline = Number.POSITIVE_INFINITY }: { readonly deadline?: number } = {}): Promise<boolean> {
      return settlesBy(
        (async () => {
          for (;;) {
            const pending: unknown[] = [writesSettled()];
            if (stopping !== undefined) pending.push(stopping, finishing, running);
            await Promise.allSettled(pending);
            if (writes.size === 0 && (stopping === undefined || running === undefined)) return;
          }
        })(),
        deadline,
      );
    },
    async dutyStarted(): Promise<void> {
      if (stopped || final) return;
      await running;
      // What the last holder recorded: send from there (a replay the sink skips, at worst).
      const stored = readPosition(await store.get(SINK_POSITION_KEY));
      if (stored.evidenceSeq > position.evidenceSeq || skipping !== undefined) {
        position = stored;
        buffer.ack(stored.evidenceSeq);
      }
      // Skipped but not recorded: looked at again.
      skipping = undefined;
      window = [];
      windowSizes.length = 0;
      windowBytes = 0;
      beyond = buffer.headEvidenceSeq > position.evidenceSeq;
      retryAfter = 0;
      wait = backoff.min;
      void pump();
    },
    async dutyStopped({ deadline = Number.POSITIVE_INFINITY }: { readonly deadline?: number } = {}): Promise<boolean> {
      clearTimeout(retry);
      clearTimeout(paced);
      retry = undefined;
      paced = undefined;
      interrupt('the evidence drain duty moved to another copy.');
      // 20-RV-4: the duty's lock is released after this, so a write that ignored its abort is waited for too.
      // 20-RV-10: until the deadline outside the shutdown (rule 3, §9.4, makes another copy's drain safe meanwhile).
      const settled = await settlesBy(Promise.all([running, writesSettled()]), deadline);
      window = [];
      windowSizes.length = 0;
      windowBytes = 0;
      beyond = true;
      wasSending = false;
      return settled;
    },
    status() {
      return { ...counts, position };
    },
  };
}
