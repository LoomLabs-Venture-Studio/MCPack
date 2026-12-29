/**
 * Catch-up: a copy reads the batches other copies appended to the shared
 * journal (ADR-001 §4.5 "With several copies", §4.7 items 2, 3, 5, 6 and 9,
 * §4.8 "A batch under one's own writer number"; D-19-09, D-19-17, D-19-18;
 * plan 19-08).
 *
 * A copy keeps a {@link JournalCursor}: its open descriptor, that file's
 * device and inode, how far it has read (`offset`) and the verified chain up
 * to there. Two ways to move it forward:
 *
 * - **Under the write lock** ({@link catchUpLocked}), before every batch this
 *   copy writes: reads every batch after `offset` and validates it as
 *   recovery does (CRC, framing, sequence continuity, both chains, record
 *   shapes), through 19-04's `recover` with `resume`. A torn tail a dead
 *   writer left is repaired as recovery repairs it (quarantine, truncate),
 *   and its `gap` record is returned for this copy to append first. Any
 *   other damage throws {@link JournalDamagedError}: the caller enters the
 *   failed state.
 * - **Fresh, without the lock** ({@link catchUpFresh}): reads only complete,
 *   valid batches and stops at the first incomplete one (it may be a batch
 *   another copy is writing right now). It never repairs. A batch whose
 *   checksums are valid but which fails validation (a forged line, T-J1) is
 *   damage either way, and throws; so is a replaced file whose snapshot isn't
 *   whole, since compaction flushes it before the rename.
 *
 * **A newer format** stops both the same way (22-14): a header whose checksum
 * is valid and whose format is above what this version reads was written by a
 * newer MCPack, so it throws `JOURNAL_NEWER_FORMAT` with startup's text. The
 * header alone decides, even while its payload is still being written. A
 * header that isn't whole yet fails its checksum and names no format.
 *
 * **File identity** (ADR-001 §4.7 item 9). Both start with one `stat` of the
 * journal's path: a different device or inode means compaction (19-15)
 * replaced the file, so the cursor reopens the path and the caller rebuilds
 * its view from the start of the new file ({@link CatchUpHooks.onReplaced}).
 * A new file refused at its first batch leaves the view, and the cursor, as
 * they were; refused later, both are the new file's up to there.
 * The same identity and size mean nothing to read: that `stat` is the whole
 * cost of an uncontended catch-up (ADR-001 §4.7 item 11). A file shorter than
 * `offset` lost bytes this copy had already applied: damage.
 *
 * What a batch means to the copy's view is the caller's
 * ({@link CatchUpHooks.onBatch}); it may throw to refuse the batch (a batch
 * under this copy's own writer number, T-J3).
 *
 * @since v2.0 (Phase 19)
 */
import { statSync } from 'node:fs';
import { JournalChain } from './chain.js';
import type { ChainOptions } from './chain.js';
import type { FileOps } from './fileops.js';
import { decodeHeader, decodePayload, HEADER_BYTES } from './format.js';
import { JournalDamagedError, isNewerFormat, JournalNewerFormatError, recover } from './recover.js';
import type { GapInput, RecoveredBatch } from './recover.js';

/**
 * A file's identity: what `rename` over the journal path changes.
 *
 * @since v2.0 (Phase 19)
 */
export interface FileIdentity {
  readonly dev: number;
  readonly ino: number;
}

/**
 * The journal file as one copy follows it (module comment). Mutated by
 * catch-up and by the writer after each batch it writes.
 *
 * @since v2.0 (Phase 19)
 */
export interface JournalCursor {
  /** The open descriptor (`r+`) this copy reads and writes through. */
  fd: number;
  /**
   * A second descriptor of the same file, opened right after {@link fd}, for an `fsync` that runs beside the writer's
   * (Phase 22): the kernel tells each descriptor of a failed write once, so of two running on one, only one hears of it.
   */
  flushFd?: number;
  /** The identity of the file behind {@link fd}. */
  identity: FileIdentity;
  /** Bytes read, validated and applied: where the next batch starts. */
  offset: number;
  /** The verified chain after those bytes. */
  chain: JournalChain;
}

/**
 * The journal path's identity and size, read without opening it. Default
 * `fs.statSync`: about a microsecond, so a fresh read on the call path costs
 * no thread-pool round trip.
 *
 * @since v2.0 (Phase 19)
 */
export type JournalStat = (path: string) => { readonly dev: number; readonly ino: number; readonly size: number };

/** @since v2.0 (Phase 19) */
export interface CatchUpHooks {
  /** One valid batch, in order, after the chain accepted it. Throwing stops catch-up (the failed state). */
  onBatch(batch: RecoveredBatch): void;
  /** The file was replaced: drop the view. Called right before the new file's first batch, or once it is read when it has none. */
  onReplaced(): void;
}

/** @since v2.0 (Phase 19) */
export interface CatchUpOptions extends CatchUpHooks {
  readonly path: string;
  readonly fileOps: FileOps;
  /** Default {@link nodeJournalStat}. */
  readonly stat?: JournalStat;
  /** Unix ms for a quarantine file's name; default `Date.now`. */
  readonly now?: () => number;
  /** The chain's options (19-15: the store's state tag source), for a replaced file's new chain. */
  readonly chainOptions?: ChainOptions;
}

/**
 * What a catch-up did.
 *
 * @since v2.0 (Phase 19)
 */
export interface CatchUpResult {
  /** Batches applied. */
  readonly batches: number;
  /** The file was replaced and the view rebuilt from its start. */
  readonly replaced: boolean;
  /** Under the lock only: a dead writer's torn tail was repaired; append this `gap` record first. */
  readonly gap: GapInput | null;
}

/**
 * Catch-up refused the journal: the copy enters the failed state. `code` is
 * `JOURNAL_DAMAGED` (damage other than a torn tail; `damage` has recovery's
 * report), `JOURNAL_SHRANK` (the file lost bytes this copy had applied) or
 * `JOURNAL_NEWER_FORMAT` (a newer MCPack wrote a batch this version can't
 * read: not damage, and nothing to truncate).
 *
 * @since v2.0 (Phase 19)
 */
export class CatchUpError extends Error {
  readonly code: 'JOURNAL_DAMAGED' | 'JOURNAL_SHRANK' | 'JOURNAL_NEWER_FORMAT';
  constructor(code: CatchUpError['code'], message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CatchUpError';
    this.code = code;
  }
}

/**
 * The default {@link JournalStat}.
 *
 * @since v2.0 (Phase 19)
 */
export const nodeJournalStat: JournalStat = (path) => {
  const s = statSync(path);
  return { dev: s.dev, ino: s.ino, size: s.size };
};

const NOTHING: CatchUpResult = Object.freeze({ batches: 0, replaced: false, gap: null });

function sameFile(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** Wraps a batch callback so it counts what it applied, and says where that ends in the file (0 for nothing). */
function counting(onBatch: CatchUpHooks['onBatch']): { readonly onBatch: CatchUpHooks['onBatch']; readonly count: () => number; readonly end: () => number } {
  let n = 0;
  let end = 0;
  return {
    onBatch(batch) {
      onBatch(batch);
      n += 1;
      end = batch.offset + HEADER_BYTES + batch.header.payloadBytes;
    },
    count: () => n,
    end: () => end,
  };
}

/** The damaged-journal refusal as a {@link CatchUpError}; anything else passes through. */
function asCatchUpError(error: unknown): unknown {
  if (error instanceof JournalDamagedError) {
    return new CatchUpError('JOURNAL_DAMAGED', `MCPack: catch-up found the journal damaged: ${error.damage.description}.`, { cause: error });
  }
  if (error instanceof JournalNewerFormatError) return new CatchUpError('JOURNAL_NEWER_FORMAT', error.message, { cause: error });
  return error;
}

/** Closes a cursor's descriptors; an error of that is ignored. */
export async function closeBoth(fileOps: FileOps, { fd, flushFd }: { readonly fd: number; readonly flushFd?: number | undefined }): Promise<void> {
  for (const open of [fd, flushFd]) if (open !== undefined) await fileOps.close(open).catch(() => undefined);
}

/** How often {@link openCurrent} opens a file that is replaced under it before it gives up. */
const OPEN_TRIES = 10;

/**
 * Opens the journal path, twice ({@link JournalCursor.flushFd}), and checks that what it opened is the file `stat`
 * describes. Without the lock another compaction may have replaced the file
 * since: then the one now there is read, to its own size. Every descriptor
 * that isn't returned is closed.
 */
async function openCurrent(options: CatchUpOptions, stat: ReturnType<JournalStat>): Promise<{ readonly fd: number; readonly flushFd: number; readonly stat: ReturnType<JournalStat> }> {
  let wanted = stat;
  for (let tries = 0; tries < OPEN_TRIES; tries += 1) {
    const fd = await options.fileOps.open(options.path, 'r+');
    let flushFd: number | undefined;
    let kept = false;
    try {
      flushFd = await options.fileOps.open(options.path, 'r');
      const now = (options.stat ?? nodeJournalStat)(options.path);
      kept = sameFile(now, wanted);
      if (kept) return { fd, flushFd, stat: wanted };
      wanted = now;
    } finally {
      if (!kept) await closeBoth(options.fileOps, { fd, flushFd });
    }
  }
  throw new Error(`MCPack: the journal file was replaced each time catch-up opened it (${OPEN_TRIES} tries).`);
}

/**
 * The file was replaced (module comment): open the new one, rebuild from its
 * start (under the lock, `recover` may repair its tail), then close the old
 * descriptor. `first` is the new file's `stat` (read once, before opening).
 *
 * When the new file is refused after its first batch, the caller's view is
 * already the new file's, and says where in it each record is. So the cursor
 * moves to the new file all the same: a stopped copy still answers reads.
 */
async function reopen(
  cursor: JournalCursor,
  options: CatchUpOptions,
  first: ReturnType<JournalStat>,
  repair: boolean,
): Promise<CatchUpResult> {
  const { fd, flushFd, stat } = await openCurrent(options, first);
  let told = false;
  const replaced = (): void => {
    if (told) return;
    told = true;
    options.onReplaced();
  };
  const tally = counting((batch) => {
    replaced();
    options.onBatch(batch);
  });
  const chain = JournalChain.empty(options.chainOptions);
  const follow = async (offset: number): Promise<void> => {
    const old = { ...cursor };
    cursor.fd = fd;
    cursor.flushFd = flushFd;
    cursor.identity = { dev: stat.dev, ino: stat.ino };
    cursor.offset = offset;
    cursor.chain = chain;
    await closeBoth(options.fileOps, old);
  };
  let offset: number;
  let gap: GapInput | null = null;
  try {
    if (repair) {
      const result = await recover(options.path, options.fileOps, {
        resume: { offset: 0, chain },
        onBatch: tally.onBatch,
        now: options.now ?? Date.now,
      });
      offset = result.bytes;
      gap = result.gap;
    } else {
      offset = await readComplete(options.fileOps, fd, 0, stat.size, chain, tally.onBatch);
    }
    replaced();
  } catch (error) {
    if (told) await follow(tally.end());
    else await closeBoth(options.fileOps, { fd, flushFd });
    throw asCatchUpError(error);
  }
  await follow(offset);
  return { batches: tally.count(), replaced: true, gap };
}

/**
 * Catch-up under the write lock (module comment). The caller holds the lock.
 *
 * @since v2.0 (Phase 19)
 */
export async function catchUpLocked(cursor: JournalCursor, options: CatchUpOptions): Promise<CatchUpResult> {
  const stat = (options.stat ?? nodeJournalStat)(options.path);
  if (!sameFile(stat, cursor.identity)) return reopen(cursor, options, stat, true);
  if (stat.size === cursor.offset) return NOTHING;
  if (stat.size < cursor.offset) {
    throw new CatchUpError('JOURNAL_SHRANK', `MCPack: the journal is ${stat.size} bytes, shorter than the ${cursor.offset} bytes this copy has read.`);
  }
  const tally = counting(options.onBatch);
  let result: Awaited<ReturnType<typeof recover>>;
  try {
    result = await recover(options.path, options.fileOps, {
      resume: { offset: cursor.offset, chain: cursor.chain },
      onBatch: tally.onBatch,
      now: options.now ?? Date.now,
    });
  } catch (error) {
    throw asCatchUpError(error);
  }
  cursor.offset = result.bytes;
  return { batches: tally.count(), replaced: false, gap: result.gap };
}

/**
 * A fresh catch-up without the write lock (module comment): complete, valid
 * batches only; never repairs.
 *
 * @since v2.0 (Phase 19)
 */
export async function catchUpFresh(cursor: JournalCursor, options: CatchUpOptions): Promise<CatchUpResult> {
  const stat = (options.stat ?? nodeJournalStat)(options.path);
  if (!sameFile(stat, cursor.identity)) return reopen(cursor, options, stat, false);
  if (stat.size <= cursor.offset) {
    if (stat.size < cursor.offset) {
      throw new CatchUpError('JOURNAL_SHRANK', `MCPack: the journal is ${stat.size} bytes, shorter than the ${cursor.offset} bytes this copy has read.`);
    }
    return NOTHING;
  }
  const tally = counting(options.onBatch);
  cursor.offset = await readComplete(options.fileOps, cursor.fd, cursor.offset, stat.size, cursor.chain, tally.onBatch);
  return { batches: tally.count(), replaced: false, gap: null };
}

/**
 * Reads complete batches from `offset` up to `size`, each verified by
 * `chain` (advanced in place) and handed to `onBatch`. Stops at the first
 * batch that isn't complete yet (a missing or unreadable header, or a payload
 * cut short or failing its checksum): another copy may be writing it.
 * Throws {@link CatchUpError} for a header of a newer format, for a complete
 * batch the chain refuses, and when what it read ends inside the snapshot
 * that opens the file.
 * Resolves with the offset after the last batch applied.
 */
async function readComplete(
  fileOps: FileOps,
  fd: number,
  offset: number,
  size: number,
  chain: JournalChain,
  onBatch: CatchUpHooks['onBatch'],
): Promise<number> {
  const head = new Uint8Array(HEADER_BYTES);
  let at = offset;
  while (at + HEADER_BYTES <= size) {
    if ((await fileOps.readAt(fd, head, at)) < HEADER_BYTES) break;
    const decoded = decodeHeader(head);
    if (!decoded.ok) {
      // `format` comes only from a header whose checksum is valid, so a half-written one never gets here (module comment).
      if (decoded.problem === 'format' && decoded.fields !== undefined && isNewerFormat(decoded.fields.format)) {
        throw asCatchUpError(new JournalNewerFormatError(decoded.fields.format, at));
      }
      break;
    }
    const header = decoded.header;
    const payload = new Uint8Array(header.payloadBytes);
    if ((await fileOps.readAt(fd, payload, at + HEADER_BYTES)) < header.payloadBytes) break;
    const frames = decodePayload(header, payload);
    if (!frames.ok) break;
    const check = chain.acceptBatch(header, frames.frames);
    if (!check.ok) {
      throw new CatchUpError(
        'JOURNAL_DAMAGED',
        `MCPack: catch-up found the journal damaged: batch seq ${header.firstSeq} from writer ${header.writer} at byte ${at} ${check.problem.detail}.`,
      );
    }
    onBatch({ offset: at, header, records: check.records });
    at += HEADER_BYTES + header.payloadBytes;
  }
  if (chain.snapshotProblem !== null) throw new CatchUpError('JOURNAL_DAMAGED', `MCPack: catch-up found the journal damaged: ${chain.snapshotProblem}.`);
  return at;
}
