/**
 * The reference file sink (19-FORMAT-DRAFT §6.3 **[PUBLIC, STABLE]**; §1;
 * D-19-24; plan 19-09). The default sink when `config.evidence.sink` isn't
 * set: `fileEvidenceSink({ dir: '<journal.dir>/evidence' })`.
 *
 * - **Files.** One `EvidenceRecord` per line, as JSON (its canonical form:
 *   the drain reads records back from the journal's canonical frames), in
 *   `evidence-<first evidenceSeq, 16 digits>.jsonl`. A file is closed for
 *   writing when the next line would take it past `maxFileBytes` (default
 *   64 MiB); a line longer than that gets a file of its own.
 * - **Durable before acknowledged.** A batch's lines are written (in full: a write the kernel cuts short is
 *   continued, and one that takes no bytes fails the write, so nothing short is acknowledged) and the file
 *   fsynced (and the directory, when a file was created) before `write`
 *   resolves; a file is fsynced before the next one is started.
 * - **What a failed `fsync` may have lost is never made good in place** (22):
 *   not by another `fsync`, which succeeds without the bytes, nor by writing
 *   them again. On ext4 a new block whose write failed stays "unwritten", and
 *   reads as zeros after a power cut whatever was written over it. Only new
 *   blocks count: lines cut off and appended again, or another file. So:
 *   - **A batch that fails is taken back** ({@link Batch}), at whatever step:
 *     nothing of it was acknowledged. The files it created are removed, newest
 *     first, and the directory flushed; then the file it went on in is cut to
 *     its size before it, and flushed. The drain sends the batch again, and it
 *     is appended as new. If taking it back fails too, that comes before
 *     anything else at the next call.
 *   - **Only what is provably the batch's own is removed or cut.** An inode
 *     number proves it only while a descriptor of that file is open: ext4
 *     gives the number of a removed file to the next new one. So the batch
 *     keeps its files open until it is acknowledged or taken back, creates
 *     none that is there already (`O_EXCL`), and removes one only while the
 *     name leads to the file it has open, which has no other name and the
 *     size the batch gave it. A file that another process wrote to, or that
 *     isn't the batch's any more, stays, and so does what is before it. By
 *     hand, a file can still be put there between that look and the removal;
 *     another copy can't do it ("Several copies", below).
 *   - **It is forgotten when the sink is reopened or closed:** from then on
 *     another copy may have the files, and have acknowledged what is in them.
 *     What the batch left is what a process that died leaves. Whole lines are
 *     sent again, for nobody acknowledged them, so the next item covers them;
 *     if another copy did since, it made them durable first, and what follows
 *     is no replay. The start of a line is cut off at the next open, and a
 *     file without a line is written to.
 *   - **A replay found in a file this instance didn't write** may be there
 *     because a process died before its `fsync`, or because that failed, and
 *     nothing tells which. So the sink copies the newest file's lines to a new
 *     file (`copy-<12 hex digits>.tmp`, which no reader takes for evidence),
 *     finds the replayed records there again, flushes it, renames it over the
 *     old one and flushes the directory: once for each file it opens, and only
 *     when a replay needs it. It cuts nothing there: the lines may be another
 *     history's, and on disk. A copy that ran out of the call's time goes on
 *     at the next one, and takes the file's place, only if nothing was done to
 *     the file since it was begun (its size and change time). A copy that a
 *     crash left is removed at the next open.
 *   - An older file needs nothing: it was flushed before the next was started.
 *   - Nor do the lines before a batch without a replay: the drain sends what
 *     follows the last number whose acknowledgement it recorded, so they were
 *     acknowledged, and flushed by whoever did that. One exception stays open:
 *     lines that were never acknowledged and are in the journal no more (the
 *     drain skipped them). If their `fsync` failed too, the first record after
 *     them may share a lost block with the last of them.
 * - **Idempotent by `evidenceSeq`,** against what its files hold now
 *   (§9.4 rule 3). It skips records at or below the highest the files hold,
 *   once it knows they are the records it holds (next item), so a replay
 *   after a crash duplicates nothing, and neither does a write
 *   after another instance over the same directory wrote: before each write
 *   it checks the newest file's name and size, and that the name still leads
 *   to the file it has open, and reads the tail again when any changed. Within a process that check and the append that follows
 *   it are one turn taken by every instance over the same directory (its real
 *   path; {@link takeTurn}), so two instances writing at the same moment hold
 *   each record once. Across processes the turn is the drain's lock (below). After a crash, a torn last line (an unacknowledged write,
 *   however long: lost blocks read as zeros, their line ends too) is cut when the sink next reads it. A batch that doesn't continue what it
 *   holds (only after files were removed by hand) starts a new file, so the
 *   break shows in the file names and in `verifyEvidenceChain`.
 * - **A replay is the same record, not only the same number** (22). After an
 *   accepted truncation, a restored backup or a new journal, the journal's
 *   evidence goes back, and its new records reuse numbers the files hold.
 *   Skipping those would acknowledge evidence the sink never stored. So each
 *   record of the batch at or below what is held must be in the files, with
 *   the same `hash`, and the first record after it must name the record held
 *   last as the one before it (`evidencePrev`). When a file holds another
 *   record, or none has it (a file moved away, a gap, a damaged line),
 *   `write` rejects with an {@link EvidenceNumberError}: nothing of the batch
 *   is stored or acknowledged, and the evidence stays in the journal. The
 *   record held last is known without a read, so a batch that goes on from it
 *   costs none. Older ones are found by their file's name, then by halving
 *   that file; before the sink says a record is in no file, it reads the
 *   files that should have it from their start.
 * - **Checkpoints** (`checkpoints`): `checkpoints.jsonl` in the same
 *   directory, `location: 'local'`, with ADR-004's compare-and-append
 *   (`appendVerdict`, 19-13). Never the off-machine tamper alarm (ADR-001
 *   §4.8): whoever can rewrite the journal can rewrite it too. Instances
 *   over the same directory in one process take turns for the checkpoint
 *   file too (its own turn, apart from the evidence files'); the
 *   check-then-append isn't atomic across processes, where only the drain
 *   duty's holder appends (19-12). A whole line is never cut, by anyone: every
 *   copy may read it without a lock. After a flush of this file that failed,
 *   the instance adds nothing to it for as long as the process runs (at the
 *   store, below).
 * - **Several copies** (plan 19-12): only the drain duty's holder sends, and
 *   to a reference file sink (the default or one configured as
 *   `config.evidence.sink`) only while it also holds the duty's lock, so the
 *   files take one appender at a time. The one exception is a local write
 *   that hangs past the journal's close bound at shutdown while another copy
 *   appends (docs/contracts.md §15.1 step 8); a cross-process lock is
 *   Phase 22's. The sink is reopened ({@link fileSinkReopen}) before a copy
 *   starts sending, and when it gives the duty up, before the lock is released;
 *   each write also reads again what another copy appended meanwhile (above).
 *   The sink can't see the lock. What it may rely on: the drain aborts a call's
 *   `signal` first, then waits for the call before it releases the lock (for
 *   `sinkTimeoutMs` and `durableWaitTimeoutMs` together, or at shutdown to the
 *   journal's close bound). So the sink looks at `signal` right before each
 *   step that changes a file (a write, a creation, a cut, a removal, a rename),
 *   and does none of it once that aborted; `close`, which comes after the lock's
 *   release, does none of it at all. A cut, a removal or a rename is one
 *   synchronous call with that look ({@link NODE_IO}), so it can't land later.
 *   A write already handed to the system can: that is the exception above. At
 *   startup the checkpoint store's 10 s run out and the lock goes in one step,
 *   without a wait, so there it can be the one line of an append. Only its own
 *   copy ("copy-", a random name) does the sink remove whenever it is done with it.
 * - **Retention** is the operator's: old evidence files may be moved or
 *   deleted, never the newest (the sink appends to it, and may put a copy in its place), and best not the one
 *   before it: a replay that reaches into a file moved away is refused
 *   (above) until the file is back. Skipping it could lose evidence without a
 *   trace; refusing it loses nothing. A replay after a crash is at most the
 *   last batch, so it reaches past the newest file only just after that one
 *   was started.
 *
 * @since v2.0 (Phase 19)
 */
import { randomBytes } from 'node:crypto';
import { constants, ftruncateSync, renameSync, unlinkSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import * as fsp from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { canonicalise } from '../canonical.js';
import { escapeForDisplay } from '../display.js';
import { isLinkRefusal, ownFinding } from '../keys/file-provider.js';
import type { FileFinding } from '../keys/file-provider.js';
import { describeValue } from '../roles.js';
import type { EvidenceRecord } from '../state/store.js';
import { appendVerdict, checkpointProblem, laterCheckpointVersion } from './checkpoint.js';
import type { Checkpoint, CheckpointStore, EvidenceSink } from './sink.js';

/**
 * Options of {@link fileEvidenceSink} (§6.3).
 *
 * @since v2.0 (Phase 19)
 */
export interface FileEvidenceSinkOptions {
  /** Absolute path of the directory; created with mode 0700 when missing. */
  readonly dir: string;
  /** A file is closed for writing before it would pass this size. Default 64 MiB (67,108,864 bytes). */
  readonly maxFileBytes?: number;
}

/** §6.3: the default rotation size, 64 MiB. @since v2.0 (Phase 19) */
export const DEFAULT_MAX_FILE_BYTES = 67_108_864;

/** The checkpoint store's file in the sink's directory (§1). @since v2.0 (Phase 19) */
export const CHECKPOINTS_FILE = 'checkpoints.jsonl';

/**
 * Evidence file names (§1): `evidence-` and the first record's `evidenceSeq` in 16 digits. Exported for
 * `readFileSinkRecords` (20-12b; `src/evidence/file-sink-reader.ts`).
 *
 * @internal
 */
export const EVIDENCE_FILE = /^evidence-(\d{16})\.jsonl$/;

/** The copy a replay is made durable in, until it takes the newest file's name (module comment). */
const COPY_FILE = /^copy-[0-9a-f]{12}\.tmp$/;

/** How much of the newest file's end is read at open: more than any one line (a record is at most 17,408 bytes). */
const TAIL_BYTES = 65_536;

/** How much of a file is copied at a time ({@link COPY_FILE}). */
const COPY_BYTES = 1_048_576;

/**
 * Each directory's turn, by its real path: the tail of a chain of the instances waiting for it. A turn is one
 * refresh, check and append (`writeBatch`); an entry is dropped once its last waiter has had its turn.
 */
const TURNS = new Map<string, Promise<void>>();

/**
 * Wait for the turn on `key`; resolves with the function that gives it up (call it once). `signal` must not be
 * aborted when this is called. A wait that `signal` aborts rejects with its reason and gives its place up at once, so
 * the instances behind it wait only for the one ahead.
 */
async function takeTurn(key: string, signal: AbortSignal): Promise<() => void> {
  const ahead = TURNS.get(key);
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = (ahead ?? Promise.resolve()).then(() => mine);
  TURNS.set(key, tail);
  void tail.then(() => {
    if (TURNS.get(key) === tail) TURNS.delete(key);
  });
  if (ahead === undefined) return release;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      ahead,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } catch (error: unknown) {
    release();
    throw error;
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  }
  return release;
}

/**
 * The sink refused a batch over its numbers: a record at or below what its files hold isn't the one they hold, or no
 * file has it (module comment). The drain says it on stderr, once for as long as the text stays the same: it names
 * the lowest such number, which doesn't move as the batch grows.
 *
 * @internal
 */
export class EvidenceNumberError extends Error {
  override readonly name = 'EvidenceNumberError';
}

/** What makes the journal's evidence go back, for both texts below. */
const WENT_BACK = 'the journal\'s evidence went back (an accepted truncation, a restored backup or a new journal)';

/** The files hold another record under this number **[DOCUMENTED]**. */
function otherRecordHeld(dir: string, evidenceSeq: number): string {
  return (
    `MCPack: the evidence file sink in ${escapeForDisplay(dir)} holds another record with evidenceSeq ${evidenceSeq} than the journal has, ` +
    `so it stored and acknowledged nothing of this batch: ${WENT_BACK}, and its new records reuse numbers the sink's files hold. ` +
    'The evidence stays in the journal, and calls go on until the buffer is full. Stop every copy, move that directory aside and keep it, ' +
    'then start again: see docs/evidence.md, "Accepting the loss".'
  );
}

/** No file has the record of this number, though what the sink holds goes past it **[DOCUMENTED]**. */
function recordNotHeld(dir: string, evidenceSeq: number): string {
  return (
    `MCPack: the evidence file sink in ${escapeForDisplay(dir)} can't tell whether it held the journal's record with evidenceSeq ${evidenceSeq}: ` +
    'its files go past that number, but none has the record, so it stored and acknowledged nothing of this batch. ' +
    'If old evidence files were moved away, put the one with that record back until the sink has caught up. ' +
    `If ${WENT_BACK}, see docs/evidence.md, "Accepting the loss".`
  );
}

/** The newest file isn't the one the batch went to any more: a plain failure, so the drain sends the batch again. */
function fileReplaced(name: string): Error {
  return new Error(`MCPack: the evidence file ${name} was moved or replaced while the sink wrote a batch, so nothing of it was acknowledged.`);
}

/** The copy of the newest file isn't what was read there before: a plain failure as well. */
function fileChanged(name: string): Error {
  return new Error(`MCPack: the evidence file ${name} changed while the sink copied it, so nothing was acknowledged.`);
}

/** The operator line when a flush of the checkpoint file failed, once ({@link onCheckpointDoubt}) **[DOCUMENTED]**. */
function checkpointsDoubtful(path: string, error: unknown): string {
  return (
    `MCPack: warning: a flush of the checkpoint file ${escapeForDisplay(path)} failed (${escapeForDisplay(error instanceof Error ? error.message : String(error))}), ` +
    'so its last lines may not be on disk. This copy adds no more checkpoints until it is restarted. Until then, unless another copy adds them, new records have no checkpoint, ' +
    'and compaction\'s journal.kept waits for one, for at most 24 hours. Once the disk is well, restart this copy: see docs/evidence.md, "The file sink".'
  );
}

/** The file name for a file starting at `evidenceSeq`. @since v2.0 (Phase 19) */
export function evidenceFileName(evidenceSeq: number): string {
  return `evidence-${String(evidenceSeq).padStart(16, '0')}.jsonl`;
}

/** The first `evidenceSeq` an evidence file's name gives. */
function firstSeqOf(name: string): number {
  return Number(EVIDENCE_FILE.exec(name)![1]);
}

/** What a line of an evidence file says of its record. A line that isn't JSON says nothing, so it holds no record. */
function lineRecord(line: string): { readonly evidenceSeq?: unknown; readonly hash?: unknown } {
  try {
    return Object(JSON.parse(line)) as { readonly evidenceSeq?: unknown };
  } catch {
    return {};
  }
}

/**
 * Where to start reading a file for the line of `evidenceSeq`: the start of a line at or before it, usually within
 * {@link TAIL_BYTES}. The file is halved, as its lines rise; at a line that says no number, or one longer than a
 * record can be, the halving stops, and more of the file is read instead.
 */
async function lineBefore(handle: FileHandle, evidenceSeq: number): Promise<number> {
  let low = 0;
  let high = (await handle.stat()).size;
  const window = Buffer.alloc(TAIL_BYTES);
  while (high - low > TAIL_BYTES) {
    const middle = Math.floor((low + high) / 2);
    const { bytesRead } = await handle.read(window, 0, TAIL_BYTES, middle);
    const bytes = window.subarray(0, bytesRead);
    const start = bytes.indexOf(0x0a) + 1;
    const end = bytes.indexOf(0x0a, start);
    const found = start === 0 || end < 0 ? undefined : lineRecord(bytes.toString('utf8', start, end)).evidenceSeq;
    if (typeof found !== 'number') break;
    if (found <= evidenceSeq) low = middle + start;
    else high = middle;
  }
  return low;
}

/**
 * The bytes from `from` to `end`, all of them. A disk error can end a read early without an error, and what is missing
 * then must not be taken for bytes without a line end.
 */
async function readRange(handle: FileHandle, from: number, end: number): Promise<Buffer> {
  const bytes = Buffer.alloc(end - from);
  for (let have = 0; have < bytes.length; ) {
    const { bytesRead } = await handle.read(bytes, have, bytes.length - have, from + have);
    if (bytesRead === 0) throw new Error('MCPack: an evidence or checkpoint file ended before its size while the sink read it.');
    have += bytesRead;
  }
  return bytes;
}

/**
 * Where the whole lines of a file of `size` bytes end; 0 when it has none. What follows is a write that was never
 * acknowledged. It can be longer than any line, for blocks that a crash lost read as zeros, the line ends in them too.
 */
async function wholeLinesEnd(handle: FileHandle, size: number): Promise<number> {
  for (let end = size; end > 0; ) {
    const from = Math.max(0, end - TAIL_BYTES);
    const at = (await readRange(handle, from, end)).lastIndexOf(0x0a);
    if (at >= 0) return from + at + 1;
    end = from;
  }
  return 0;
}

/** The whole lines of a file from the line that starts at `at`, a window at a time. Bytes after the last line end are none. */
async function* linesFrom(handle: FileHandle, at: number, signal: AbortSignal): AsyncGenerator<readonly string[]> {
  const window = Buffer.alloc(TAIL_BYTES);
  /** The start of a line whose end isn't read yet. */
  let begun: Buffer[] = [];
  for (let from = at; ; ) {
    signal.throwIfAborted();
    const { bytesRead } = await handle.read(window, 0, TAIL_BYTES, from);
    if (bytesRead === 0) return;
    from += bytesRead;
    const end = window.lastIndexOf(0x0a, bytesRead - 1) + 1;
    if (end > 0) yield Buffer.concat([...begun.splice(0), window.subarray(0, end)]).toString('utf8').split('\n');
    begun.push(Buffer.from(window.subarray(end, bytesRead)));
  }
}

/**
 * Internal (tests): the file system calls the sink makes, so a test can see
 * that each file is fsynced before `write` resolves (SK-4).
 *
 * @since v2.0 (Phase 19)
 */
export interface FileSinkIo {
  mkdir(path: string, options: { recursive: true; mode: number }): Promise<unknown>;
  readdir(path: string): Promise<string[]>;
  /**
   * `noFollow` (21A-12b): open without following a link (`O_NOFOLLOW`), for each evidence or checkpoint file the sink
   * reads or appends to; a seam that doesn't honour it only loses the link refusal, the descriptor check still runs.
   */
  open(path: string, flags: string, mode?: number, noFollow?: boolean): Promise<FileHandle>;
  /** Default `fs.promises`' (22); optional so existing seams still fit. */
  rename?(from: string, to: string): Promise<void>;
  unlink?(path: string): Promise<void>;
  /** Default the handle's own. */
  truncate?(handle: FileHandle, length: number): Promise<void>;
  /** Unused since 19-13 (the checkpoint store reads only its file's tail, through `open`); optional so existing seams still fit. */
  readFile?(path: string, encoding: 'utf8'): Promise<string>;
}

/** The flags `r`, `r+`, `a` and `ax` mean, as numbers, so `O_NOFOLLOW` can be added. */
const NUMERIC_FLAGS: Readonly<Record<string, number>> = {
  r: constants.O_RDONLY,
  'r+': constants.O_RDWR,
  a: constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT,
  ax: constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_EXCL,
};

/**
 * The real calls. Those that remove, cut or replace a file are done when they return: together with the look at
 * `signal` right before, one step that nothing comes into. Handed to the thread pool, one could wait there while the
 * drain's lock goes to another copy. Exported for tests.
 *
 * @internal
 */
export const NODE_IO = {
  mkdir: (path, options) => fsp.mkdir(path, options),
  readdir: (path) => fsp.readdir(path),
  open: (path, flags, mode, noFollow) =>
    fsp.open(path, noFollow === true && flags in NUMERIC_FLAGS ? NUMERIC_FLAGS[flags]! | (constants.O_NOFOLLOW ?? 0) : flags, mode),
  rename: async (from, to) => renameSync(from, to),
  unlink: async (path) => unlinkSync(path),
  truncate: async (handle, length) => ftruncateSync(handle.fd, length),
} satisfies FileSinkIo;

/** What the key file's refusal says of each finding (`src/keys/file-provider.ts`), for a file or directory of the sink. */
function sinkReason(finding: FileFinding, directory: boolean): string {
  switch (finding.kind) {
    case 'symlink':
      return 'is a symlink';
    case 'type':
      return directory ? 'is not a directory' : 'is not a regular file';
    case 'mode':
      return `is readable or writable by group or others (mode ${finding.mode.toString(8)})`;
    case 'owner':
      return 'is not owned by the user running MCPack';
  }
}

/** `MCPack: the evidence file sink's <directory|file> <path> <reason>; see docs/evidence.md.` (21A-12b; draft §1.4, A-33). */
function sinkRefusal(path: string, finding: FileFinding, directory: boolean): Error {
  return new Error(
    `MCPack: the evidence file sink's ${directory ? 'directory' : 'file'} ${escapeForDisplay(path)} ${sinkReason(finding, directory)}; see docs/evidence.md.`,
  );
}

/**
 * The reference file sink (module comment; §6.3).
 *
 * @since v2.0 (Phase 19)
 */
export function fileEvidenceSink(options: FileEvidenceSinkOptions): EvidenceSink {
  return createFileEvidenceSink(options, NODE_IO);
}

function errorCode(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code;
}

/** Fsync a directory, so a file created in it survives a crash. Filesystems that can't (EINVAL) are skipped. */
async function syncDir(io: FileSinkIo, dir: string): Promise<void> {
  const handle = await io.open(dir, 'r');
  try {
    await handle.sync();
  } catch (error: unknown) {
    if (errorCode(error) !== 'EINVAL') throw error;
  } finally {
    await handle.close();
  }
}

/** A file being appended to, and its size as far as its writer knows: only what a write said it wrote is counted. */
interface Appending {
  readonly handle: FileHandle;
  bytes: number;
}

interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

/**
 * Whether `b` is the file `a`. Only while a descriptor of `a` is open: once nobody has a removed file open, its number
 * may go to the next new file (on ext4 it does, at once).
 */
function sameFile(a: FileIdentity | undefined, b: FileIdentity): boolean {
  return a?.dev === b.dev && a.ino === b.ino;
}

/** Whether `b` is the file `a`, and nothing was done to it since: for where no descriptor stayed open. */
function untouched(a: BigIntStats | undefined, b: BigIntStats): boolean {
  return sameFile(a, b) && a!.size === b.size && a!.ctimeNs === b.ctimeNs;
}

/** An evidence file, open for appending: its name and identity, and whether this instance flushed its name, and every byte of it. */
interface OpenFile extends Appending, FileIdentity {
  readonly name: string;
  named: boolean;
  flushed: boolean;
}

/** What a batch did to the files, so that it can be taken back (module comment). */
interface Batch {
  /** The newest file when it began, open until the batch is acknowledged or taken back. */
  readonly first: OpenFile | undefined;
  /** That file's size before the batch's first line there; undefined while none was written. */
  before?: number;
  /**
   * The files it created, in order, each from just before that: `file` is there once the file is, and stays open as
   * `first` does, so that its number is no other file's ({@link sameFile}).
   */
  readonly created: { readonly name: string; file?: Appending }[];
}

/**
 * Write all of `data` to `file`. A write the kernel cuts short (the disk fills partway; a signal) resolves with the
 * count it wrote, not an error, so the rest is written in further calls; one that takes no bytes throws, so the
 * caller never acknowledges lines that aren't fully in the file. `signal` is looked at right before each call.
 */
async function writeAll(file: Appending, data: string | Uint8Array, signal: AbortSignal): Promise<void> {
  const total = typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : data.length;
  let written = 0;
  let bytes = typeof data === 'string' ? undefined : data;
  while (written < total) {
    signal.throwIfAborted();
    // The usual write is one call with the string as it is; a short one continues from the byte it stopped at.
    const { bytesWritten } = bytes === undefined ? await file.handle.write(data as string) : await file.handle.write(bytes, written, total - written);
    if (!(bytesWritten > 0)) throw new Error('MCPack: a write to an evidence file wrote no bytes (the disk may be full).');
    written += bytesWritten;
    file.bytes += bytesWritten;
    if (written < total) bytes ??= Buffer.from(data as string, 'utf8');
  }
}

/** The file a path leads to, never through a link; undefined when there is none. */
async function lstatOf(path: string): Promise<BigIntStats | undefined> {
  return fsp.lstat(path, { bigint: true }).catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  });
}

/** Each reference file sink's reopen (below), by the sink object: nothing on the frozen public object, no public API. */
const REOPEN = new WeakMap<object, () => Promise<void>>();

/** Who is told, once, that a reference file sink is in doubt about its checkpoint file, by the sink object. */
const CHECKPOINT_DOUBT = new WeakMap<object, (line: string) => void>();

/**
 * Internal: `say` gets the operator line when `sink`, a reference file sink, adds no more checkpoints because a flush
 * of its checkpoint file failed: once, for that lasts as long as the process (`serve.ts`). Nothing for any other sink.
 *
 * @internal
 */
export function onCheckpointDoubt(sink: object, say: (line: string) => void): void {
  CHECKPOINT_DOUBT.set(sink, say);
}

/** Each reference file sink's resolved directory, by the sink object (the fingerprint names it, draft §1.7). */
const DIRECTORIES = new WeakMap<object, string>();

/** Each reference file sink's startup check (21A-12b), by the sink object. */
const STARTUP_CHECKS = new WeakMap<object, () => Promise<void>>();

/**
 * Internal: when `sink` is a reference file sink, its startup check (21A-12b; draft §1.4, A-33): the directory, then
 * the files it would read or append to first, each opened without following a link and checked by descriptor. `serve.ts`
 * runs it before the drain starts, in both modes; it rejects with the refusal text. Undefined for any other sink.
 *
 * @internal
 */
export function fileSinkStartupCheck(sink: unknown): (() => Promise<void>) | undefined {
  return typeof sink === 'object' && sink !== null ? STARTUP_CHECKS.get(sink) : undefined;
}

/**
 * Internal: the resolved directory of `sink` when it is a reference file sink (made by {@link fileEvidenceSink} or
 * {@link createFileEvidenceSink}), else undefined. Recorded when the sink was made, so startup reads it from the
 * sink object (draft §1.5 step 1).
 *
 * @internal
 */
export function fileSinkDirectory(sink: unknown): string | undefined {
  return typeof sink === 'object' && sink !== null ? DIRECTORIES.get(sink) : undefined;
}

/**
 * Internal: when `sink` is a reference file sink (made by
 * {@link fileEvidenceSink} or {@link createFileEvidenceSink}), its reopen;
 * else undefined. Several copies (plan 19-12; review I-5): its files take
 * one appender at a time, and a copy that starts sending reopens it first:
 * the handle closes, and the next write reads the newest file again, with
 * the same `dir`, `maxFileBytes` and `io`. Since M1 each write also checks
 * whether the files changed (`refresh`), so the reopen is no longer what
 * keeps copies from writing a record twice. It is what makes the sink forget
 * a batch that failed and that it couldn't take back yet (22; module
 * comment): `serve.ts` calls it again when the copy gives the duty up, before
 * the lock is released.
 * `src/evidence/sink.ts` calls it to recognise a configured one, which it
 * returns as it is (carry 22, 20-02), and `src/serve.ts` to reopen the sink
 * before sending.
 *
 * @since v2.0 (Phase 19)
 */
export function fileSinkReopen(sink: unknown): (() => Promise<void>) | undefined {
  return typeof sink === 'object' && sink !== null ? REOPEN.get(sink) : undefined;
}

/**
 * {@link fileEvidenceSink} over `io` (tests pass a recording one).
 *
 * @since v2.0 (Phase 19)
 */
export function createFileEvidenceSink(options: FileEvidenceSinkOptions, io: FileSinkIo): EvidenceSink {
  const raw: unknown = options;
  if (typeof raw !== 'object' || raw === null) {
    throw new Error(`MCPack: fileEvidenceSink needs options { dir, maxFileBytes? }, but they are ${describeValue(raw)}.`);
  }
  const { dir, maxFileBytes = DEFAULT_MAX_FILE_BYTES } = options;
  if (typeof dir !== 'string' || !isAbsolute(dir)) {
    throw new Error(`MCPack: fileEvidenceSink's dir must be an absolute path, but it is ${typeof dir === 'string' ? JSON.stringify(dir) : describeValue(dir)}.`);
  }
  if (typeof maxFileBytes !== 'number' || !Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) {
    throw new Error(`MCPack: fileEvidenceSink's maxFileBytes must be a positive whole number of bytes, but it is ${describeValue(maxFileBytes)}.`);
  }

  // What the sink and its checkpoint store name as their destinations (A-32): `file:` and the resolved directory,
  // and `file:` and the resolved path of `checkpoints.jsonl`. Each fits the 512 bytes `destination` allows.
  const resolvedDir = resolve(dir);
  const sinkDestination = `file:${resolvedDir}`;
  const checkpointsDestination = `file:${join(resolvedDir, CHECKPOINTS_FILE)}`;
  if (Buffer.byteLength(checkpointsDestination, 'utf8') > 512) {
    throw new Error("MCPack: fileEvidenceSink's dir is too long: the destination it names, file: and the path of its checkpoints file, must fit in 512 bytes.");
  }

  /**
   * Open a file the sink reads or appends to (21A-12b; draft §1.4, A-33): without following a link, then its
   * descriptor checked by `fstat` (a regular file this user owns, no group or other access) before the first byte is
   * read or written, as the key file is. A refusal here fails the write that asked; the drain tries again. `made` takes
   * the handle over as soon as there is one: whatever fails then, it stays open.
   */
  const openChecked = async (path: string, flags: string, mode?: number, made?: (handle: FileHandle) => void): Promise<FileHandle> => {
    let handle: FileHandle;
    try {
      handle = await io.open(path, flags, mode, true);
    } catch (error: unknown) {
      if (isLinkRefusal(error)) throw sinkRefusal(path, { kind: 'symlink' }, false);
      throw error;
    }
    made?.(handle);
    try {
      const finding = ownFinding(await handle.stat());
      if (finding !== undefined) throw sinkRefusal(path, finding, false);
    } catch (error: unknown) {
      if (made === undefined) await handle.close().catch(() => undefined);
      throw error;
    }
    return handle;
  };

  /** The highest `evidenceSeq` held, as this instance last read or wrote it; 0 for none. */
  let held = 0;
  /** That record's `hash`; undefined when it wasn't read (nothing held, or an empty newest file). */
  let heldHash: string | undefined;
  /** The newest file, open for appending. */
  let current: OpenFile | undefined;
  /** The batch that failed and isn't taken back yet. */
  let failed: Batch | undefined;
  /** A copy that ran out of the call's time, and the file it is of, as it was: the next call goes on with it, or a large file would never be done. */
  let begun: { readonly of: BigIntStats; readonly copy: OpenFile } | undefined;
  /** The files that the last batch finished: closed at the next call, for nothing comes between the last check and the answer. */
  const finishedLast: Appending[] = [];
  let opening: Promise<void> | undefined;
  /** One write at a time (the drain never overlaps them; a direct caller might). */
  let queue: Promise<unknown> = Promise.resolve();

  const rename = io.rename ?? NODE_IO.rename;
  const unlink = io.unlink ?? NODE_IO.unlink;
  const truncate = io.truncate ?? ((handle: FileHandle, length: number): Promise<void> => handle.truncate(length));

  /** The evidence files' names, in order. */
  const evidenceFiles = async (): Promise<string[]> => (await io.readdir(dir)).filter((name) => EVIDENCE_FILE.test(name)).sort();

  const openFile = async (handle: FileHandle, name: string, bytes: number): Promise<OpenFile> => {
    const { dev, ino } = await handle.stat({ bigint: true });
    return { handle, name, bytes, dev, ino, named: false, flushed: false };
  };

  /** Open (or create; with `ax`, only that) the file `name`, `bytes` long, for appends only (O_APPEND): a write never lands anywhere but the end. */
  const openNewest = async (name: string, bytes: number, signal: AbortSignal, flags = 'a'): Promise<OpenFile> => {
    signal.throwIfAborted();
    const handle = await openChecked(join(dir, name), flags, 0o600);
    try {
      return await openFile(handle, name, bytes);
    } catch (error: unknown) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  };

  /** Start the evidence file `name` for `batch`. Never one that is there already: it would be somebody else's. */
  const createFile = async (name: string, batch: Batch, signal: AbortSignal): Promise<OpenFile> => {
    signal.throwIfAborted();
    const created: Batch['created'][number] = { name };
    batch.created.push(created);
    const handle = await openChecked(join(dir, name), 'ax', 0o600, (made) => {
      created.file = { handle: made, bytes: 0 };
    });
    const file: OpenFile = { ...(await openFile(handle, name, 0)), flushed: true };
    created.file = file;
    return file;
  };

  const closeFiles = async (files: readonly (Appending | undefined)[]): Promise<void> => {
    for (const file of files) await file?.handle.close().catch(() => undefined);
  };

  const closeFinished = (): Promise<void> => closeFiles(finishedLast.splice(0));

  const closeCurrent = async (): Promise<void> => {
    const open = current;
    current = undefined;
    opening = undefined;
    await open?.handle.close().catch(() => undefined);
    await closeFinished();
  };

  /** Find the newest file, cut a torn last line, and read the highest `evidenceSeq` held. */
  const prepare = async (signal: AbortSignal): Promise<void> => {
    await io.mkdir(dir, { recursive: true, mode: 0o700 });
    // One that a process left when it died; one that can't be removed now is tried again at the next open.
    for (const name of await io.readdir(dir)) {
      if (!COPY_FILE.test(name) || name === begun?.copy.name) continue;
      signal.throwIfAborted();
      await unlink(join(dir, name)).catch(() => undefined);
    }
    const newest = (await evidenceFiles()).at(-1);
    heldHash = undefined;
    if (newest === undefined) {
      held = 0;
      return;
    }
    const path = join(dir, newest);
    const handle = await openChecked(path, 'r+');
    try {
      const read = await handle.stat({ bigint: true });
      const size = Number(read.size);
      // Bytes after the last line end are a write the sink never acknowledged.
      const keep = await wholeLinesEnd(handle, size);
      if (keep < size) {
        signal.throwIfAborted();
        await truncate(handle, keep);
        await handle.sync();
      }
      if (keep === 0) {
        held = firstSeqOf(newest) - 1;
      } else {
        const from = Math.max(0, keep - TAIL_BYTES);
        const tail = await readRange(handle, from, keep);
        const lastNewline = tail.length - 1;
        // The last line starts after the line end before it. A tail that starts with its last line end holds none of
        // that line (and lastIndexOf with a negative offset would wrap to the buffer's end): it starts at 0, which is
        // the file's start, or before the tail.
        const start = lastNewline === 0 ? 0 : tail.lastIndexOf(0x0a, lastNewline - 1) + 1;
        if (start === 0 && from > 0) throw new Error(`MCPack: the evidence file ${newest} has a line over ${TAIL_BYTES} bytes.`);
        let last: unknown;
        try {
          last = JSON.parse(tail.subarray(start, lastNewline).toString('utf8'));
        } catch {
          throw new Error(`MCPack: the last line of the evidence file ${newest} isn't JSON.`);
        }
        const evidenceSeq: unknown = typeof last === 'object' && last !== null ? (last as { evidenceSeq?: unknown }).evidenceSeq : undefined;
        if (typeof evidenceSeq !== 'number' || !Number.isSafeInteger(evidenceSeq) || evidenceSeq < 1) {
          throw new Error(`MCPack: the last line of the evidence file ${newest} has no evidenceSeq.`);
        }
        held = evidenceSeq;
        const hash: unknown = (last as { hash?: unknown }).hash;
        if (typeof hash === 'string') heldHash = hash;
      }
      const found = await openNewest(newest, keep, signal);
      if (!sameFile(read, found)) {
        await closeFiles([found]);
        throw fileReplaced(newest);
      }
      current = found;
    } finally {
      await handle.close();
    }
  };

  /**
   * §9.4 rule 3 (M1): idempotence holds against what the files hold now. Another instance over the same directory
   * (another copy of the deployment; the drain moves between copies) may have written since this one last read or
   * wrote: appended to the newest file, or started a newer one. Both show here, without reading any file: the newest
   * name, from the directory, and that file's size, against what this instance last knew. Only when either changed is
   * the tail read again (`prepare`, on the next `ready`). Whole lines are only ever appended (O_APPEND) or a torn
   * tail cut, so any change moves the size or the newest name. A file put in its place under the same name (a copy
   * put back, another tool's rewrite) is another file, by device and inode: writing on to the open one would store
   * the records in a file the directory no longer has.
   */
  const refresh = async (): Promise<void> => {
    if (opening === undefined) return;
    try {
      const newest = (await evidenceFiles()).at(-1);
      if (newest === current?.name) {
        if (current === undefined) return;
        const { dev, ino, size } = await fsp.lstat(join(dir, current.name), { bigint: true });
        if (dev === current.dev && ino === current.ino && size === BigInt(current.bytes)) return;
      }
    } catch (error: unknown) {
      await closeCurrent();
      throw error;
    }
    await closeCurrent();
  };

  const ready = (signal: AbortSignal): Promise<void> => {
    opening ??= prepare(signal).catch((error: unknown) => {
      opening = undefined;
      throw error;
    });
    return opening;
  };

  /** This directory's key for the turn: its real path, so a link and the directory itself share one. Found once. */
  let turnKey: string | undefined;
  const keyOfDir = async (): Promise<string> => {
    if (turnKey === undefined) {
      await io.mkdir(dir, { recursive: true, mode: 0o700 });
      turnKey = await fsp.realpath(dir).catch(() => dir);
    }
    return turnKey;
  };

  /** One write, taking the directory's turn: every instance over it in this process queues here (module comment). */
  const writeInTurn = async (batch: readonly EvidenceRecord[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }> => {
    signal.throwIfAborted();
    const key = await keyOfDir();
    signal.throwIfAborted();
    const release = await takeTurn(key, signal);
    try {
      signal.throwIfAborted();
      return await writeBatch(batch, signal);
    } finally {
      release();
    }
  };

  /**
   * The records with the numbers `from` to `to` that the files hold: each number's hashes. It reads from the line of
   * `from`, in the last file whose name isn't past it, through the line of `to`. `plainly`: every line of
   * those files, for files whose lines don't rise one by one (edited by hand, or written twice by an early build).
   * With `copy`, the file of that name is read instead of the newest one.
   */
  const readHeld = async (from: number, to: number, plainly: boolean, signal: AbortSignal, copy?: string): Promise<Map<number, readonly string[]>> => {
    const stored = new Map<number, readonly string[]>();
    const names = (await evidenceFiles()).filter((name) => firstSeqOf(name) <= to);
    const first = Math.max(0, names.filter((name) => firstSeqOf(name) <= from).length - 1);
    for (const name of names.slice(first)) {
      const handle = await openChecked(join(dir, copy !== undefined && name === current?.name ? copy : name), 'r');
      try {
        for await (const lines of linesFrom(handle, plainly || firstSeqOf(name) >= from ? 0 : await lineBefore(handle, from), signal)) {
          for (const line of lines) {
            const { evidenceSeq, hash } = lineRecord(line);
            if (typeof evidenceSeq !== 'number' || evidenceSeq < from) continue;
            if (evidenceSeq <= to && typeof hash === 'string') stored.set(evidenceSeq, [...(stored.get(evidenceSeq) ?? []), hash]);
            if (evidenceSeq >= to && !plainly) return stored;
          }
        }
      } finally {
        await handle.close();
      }
    }
    return stored;
  };

  /** Refuse a batch unless it goes on from the records held (module comment); with `copy`, as that file has them, all of them read. */
  const checkNumbers = async (batch: readonly EvidenceRecord[], signal: AbortSignal, copy?: string): Promise<void> => {
    const known = copy === undefined ? heldHash : undefined;
    const replayed = batch.filter((record) => record.evidenceSeq <= held);
    /** What the batch says the sink holds. */
    const claims: { readonly evidenceSeq: number; readonly hash: string }[] = [...replayed];
    const next = batch.find((record) => record.evidenceSeq > held);
    if (held > 0 && next?.evidenceSeq === held + 1) claims.push({ evidenceSeq: held, hash: next.evidencePrev });
    const unread = known === undefined ? claims : claims.filter((claim) => claim.evidenceSeq < held);
    let missing: EvidenceRecord | undefined;
    for (const plainly of [false, true]) {
      const stored = unread.length === 0 ? new Map<number, readonly string[]>() : await readHeld(unread[0]!.evidenceSeq, unread.at(-1)!.evidenceSeq, plainly, signal, copy);
      if (known !== undefined) stored.set(held, [known]);
      const other = claims.find((claim) => stored.get(claim.evidenceSeq)?.includes(claim.hash) === false);
      if (other !== undefined) throw new EvidenceNumberError(otherRecordHeld(resolvedDir, other.evidenceSeq));
      // Not the number of the record before the batch's first new one: a sink whose files start with that one holds none.
      missing = replayed.find((record) => !stored.has(record.evidenceSeq));
      if (missing === undefined) return;
    }
    throw new EvidenceNumberError(recordNotHeld(resolvedDir, missing!.evidenceSeq));
  };

  /** Throws when the name no longer leads to the file that is open: what is written there isn't in the directory. */
  const checkInPlace = async (file: OpenFile): Promise<void> => {
    if (!sameFile(await lstatOf(join(dir, file.name)), file)) throw fileReplaced(file.name);
  };

  const dropCopy = async (copy: OpenFile | undefined): Promise<void> => {
    if (copy === undefined) return;
    await copy.handle.close().catch(() => undefined);
    await unlink(join(dir, copy.name)).catch(() => undefined);
  };

  /** Copy the newest file's lines to a new file, flush that and put it in the old one's place (module comment). */
  const renew = async (batch: readonly EvidenceRecord[], signal: AbortSignal): Promise<void> => {
    const old = current!;
    let copy = begun?.copy;
    let of = begun?.of;
    begun = undefined;
    let source: FileHandle | undefined;
    try {
      source = await openChecked(join(dir, old.name), 'r');
      const now = await source.stat({ bigint: true });
      if (!untouched(of, now)) {
        await dropCopy(copy);
        copy = undefined;
        of = now;
      }
      copy ??= await openNewest(`copy-${randomBytes(6).toString('hex')}.tmp`, 0, signal, 'ax');
      // Read and written, never `copyFile`: a filesystem that shares blocks between files would share the lost ones.
      const window = Buffer.alloc(COPY_BYTES);
      while (copy.bytes < old.bytes) {
        const { bytesRead } = await source.read(window, 0, Math.min(COPY_BYTES, old.bytes - copy.bytes), copy.bytes);
        if (bytesRead === 0) throw fileChanged(old.name);
        await writeAll(copy, window.subarray(0, bytesRead), signal);
      }
      // What was read above came from memory, perhaps: the copy must have what the batch was compared with.
      await checkNumbers(batch, signal, copy.name).catch((error: unknown) => {
        throw error instanceof EvidenceNumberError ? fileChanged(old.name) : error;
      });
      await copy.handle.sync();
      // Last, so that a write the drain gave up on doesn't put an old copy over what another process wrote since, or somebody edited.
      const found = await lstatOf(join(dir, old.name));
      if (!sameFile(found, old) || found!.size !== BigInt(old.bytes) || !untouched(of, found!)) throw fileReplaced(old.name);
      signal.throwIfAborted();
      await rename(join(dir, copy.name), join(dir, old.name));
    } catch (error: unknown) {
      if (of !== undefined && copy !== undefined && signal.aborted && error === signal.reason) begun = { of, copy };
      else await dropCopy(copy);
      await closeCurrent();
      throw error;
    } finally {
      await source?.close().catch(() => undefined);
    }
    current = { ...copy, name: old.name, flushed: true };
    await old.handle.close().catch(() => undefined);
  };

  /** Let go of the batch that failed. What isn't taken back by then stays, in files of an unknown past (module comment). */
  const forgetBatch = async (): Promise<void> => {
    const batch = failed;
    failed = undefined;
    await closeFiles([batch?.first, ...(batch?.created ?? []).map(({ file }) => file)]);
  };

  /**
   * Take back the batch that failed (module comment). Throws when that fails too: it is then still to be done. Each step
   * that changes a file comes right after the look at that file and at `signal`, which the drain aborts before it gives
   * the duty's lock up: until then no other copy writes here.
   */
  const takeBack = async (signal: AbortSignal): Promise<void> => {
    const { first, before, created } = failed!;
    let ours = true;
    for (const { name, file } of [...created].reverse()) {
      const found = await lstatOf(join(dir, name));
      // Never created, moved away by hand, or removed by an earlier try.
      if (found === undefined) continue;
      // Asked last: a file that was replaced since has no name left.
      const own = await file?.handle.stat({ bigint: true });
      ours = own !== undefined && sameFile(own, found) && own.nlink === 1n && own.size === BigInt(file!.bytes);
      if (!ours) break;
      signal.throwIfAborted();
      await unlink(join(dir, name));
    }
    // Before the cut: a power cut between the two must not leave a newer file behind lines that are gone.
    if (created.length > 0) await syncDir(io, dir);
    // Longer than this instance made it: another process appended, and what it wrote may be acknowledged.
    if (ours && first !== undefined && before !== undefined && (await first.handle.stat()).size === first.bytes) {
      signal.throwIfAborted();
      await truncate(first.handle, before);
      first.bytes = before;
      await first.handle.sync();
    }
    await forgetBatch();
  };

  const writeBatch = async (records: readonly EvidenceRecord[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }> => {
    if (failed !== undefined) await takeBack(signal);
    await closeFinished();
    await refresh();
    await ready(signal);
    await checkNumbers(records, signal);
    // An empty batch is answered with what is held: all of the file, then.
    const replay = (records[0]?.evidenceSeq ?? 0) <= held;
    if (current !== undefined && replay && !current.flushed) await renew(records, signal);
    let last = held;
    let lastHash = heldHash;
    /** The lines for the open file that aren't written yet. */
    let text = '';
    let textBytes = 0;
    const batch: Batch = { first: current, created: [] };
    /** Write those lines and flush the file. */
    const put = async (file: OpenFile): Promise<void> => {
      if (file === batch.first && text !== '') batch.before = file.bytes;
      await writeAll(file, text, signal);
      await file.handle.sync();
    };
    /** Whoever made the newest file, or put it there, may have died before its name was flushed. */
    const nameIt = async (file: OpenFile): Promise<void> => {
      if (!file.named) await syncDir(io, dir);
      file.named = true;
    };
    try {
      if (current !== undefined) {
        if (replay) await nameIt(current);
        // Reading and copying a replay takes a while, and the operator may have put another file there meanwhile.
        await checkInPlace(current);
      }
      for (const record of records) {
        const seq = record.evidenceSeq;
        if (seq <= last) continue;
        const line = `${JSON.stringify(record)}\n`;
        const bytes = Buffer.byteLength(line, 'utf8');
        // Only the next record continues the open file: an emptied first file (its one line torn) holds 0, and a
        // batch starting past 1 goes to a file of its own, named for its first record (§1).
        const continues = seq === last + 1;
        const size: number = current === undefined ? 0 : current.bytes + textBytes;
        if (current === undefined || !continues || (size > 0 && size + bytes > maxFileBytes)) {
          const finished: OpenFile | undefined = current;
          // Finish the file (written and fsynced, and still in the directory) before the next one starts.
          if (finished !== undefined) {
            await put(finished);
            await checkInPlace(finished);
          }
          text = '';
          textBytes = 0;
          current = await createFile(evidenceFileName(seq), batch, signal);
          // Once more: until the next one was there it was the newest, whose replacement is to be noticed.
          if (finished !== undefined) await checkInPlace(finished);
        }
        text += line;
        textBytes += bytes;
        last = seq;
        lastHash = record.hash;
      }
      if (last === held) return { ackedThroughSeq: held };
      await put(current!);
      await nameIt(current!);
      await checkInPlace(current!);
    } catch (error: unknown) {
      current = undefined;
      opening = undefined;
      failed = batch;
      // One that fails is tried again before anything else (above).
      await takeBack(signal).catch(() => undefined);
      throw error;
    }
    for (const file of [batch.first, ...batch.created.map((created) => created.file)]) if (file !== undefined && file !== current) finishedLast.push(file);
    held = last;
    heldHash = lastHash;
    return { ackedThroughSeq: held };
  };

  // ─── The local checkpoint store (§6.3; ADR-004 CheckpointStore; 19-13) ────
  //
  // checkpoints.jsonl **[DOCUMENTED]**: one Checkpoint per line, its canonical JSON, each line ended by "\n", in
  // append order, each naming the line before by digest (`parseCheckpointsFile` in checkpoint.ts reads it whole,
  // for `mcpack journal verify --checkpoints`). Only the tail is read here; blank lines hold nothing. A last line
  // without its "\n" is an append that never completed, so never acknowledged: `latest` ignores it and the next
  // append cuts it first.
  //
  // What is answered is on disk (22; "What a failed fsync may have lost", module comment). A whole line is never cut:
  // `latest` needs no lock, so another copy may have answered from it as soon as it was there. So when a flush of
  // the file or of its name fails, this instance is in doubt about what is after the lines before it, and stays so for
  // as long as the process runs: it answers only while the file's whole lines end with those, appends nothing, and says
  // so once ({@link onCheckpointDoubt}). Nothing is mended in place, and no copy is made as of an evidence file, for
  // this one is never rotated. A write that failed or stopped partway is no such case: no flush reported a loss, so the
  // next append cuts what has no line end, and a line that did get there whole is flushed like another process's.
  // Lines this instance didn't write may be of a process that died before its `fsync`, or before the directory's: both
  // are flushed before the first answer from them. So one case stays open: an `fsync` failed, and another copy, or a
  // new process without a reboot, goes on from that line. Its flush succeeds, and a power cut can still take that line
  // and what follows it.

  const checkpointsPath = join(dir, CHECKPOINTS_FILE);

  // Rule 5's refusals (draft §2.3; B-20-7) are fixed texts: never a key or value of the checkpoint refused
  // (checkpointProblem's answers are fixed too). Neither is `ok` or `conflict`, which keeps one meaning: a stale view.
  const OTHER_DEPLOYMENT = "MCPack: the checkpoint store holds another deployment's chain, so it refused this checkpoint.";

  /** The file as this instance last flushed it, with its name. */
  let flushedCheckpoints: BigIntStats | undefined;
  /** Where the lines end that are known to be on disk, once a flush of the file failed. */
  let doubtful: number | undefined;

  /** Flush the file, whose lines through `known` are on disk, and with `name` its name too. */
  const flush = async (handle: FileHandle, known: number, name: boolean): Promise<void> => {
    try {
      await handle.sync();
      if (name) await syncDir(io, dir);
    } catch (error: unknown) {
      if (doubtful === undefined) CHECKPOINT_DOUBT.get(sink)?.(checkpointsDoubtful(checkpointsPath, error));
      doubtful = known;
      throw error;
    }
  };

  const inDoubt = (): Error => new Error(`MCPack: a flush of ${CHECKPOINTS_FILE} failed, so its last lines may not be on disk; this process adds none until it is restarted.`);

  /**
   * The last complete line and where the file's complete lines end; null when the file is missing or holds none.
   * With `passLater`, a last line of a later checkpoint version (§2.4) is returned as it is, whatever its shape, for
   * startup to refuse by name: only `latest` passes it; `append` refuses it, since it can't judge a successor.
   */
  const tail = async (passLater = false): Promise<{ readonly latest: Checkpoint | null; readonly end: number; readonly file: BigIntStats } | null> => {
    let handle: FileHandle;
    try {
      handle = await openChecked(checkpointsPath, 'r');
    } catch (error: unknown) {
      if (errorCode(error) === 'ENOENT') return null;
      throw error;
    }
    try {
      const file = await handle.stat({ bigint: true });
      const end = await wholeLinesEnd(handle, Number(file.size));
      if (doubtful !== undefined && end > doubtful) throw inDoubt();
      const from = Math.max(0, end - TAIL_BYTES);
      const bytes = await readRange(handle, from, end);
      // The last non-empty complete line (blank lines hold no checkpoint).
      let stop = bytes.length - 1;
      while (stop > 0 && bytes[stop - 1] === 0x0a) stop -= 1;
      if (stop <= 0) {
        if (from > 0) throw new Error(`MCPack: ${CHECKPOINTS_FILE} has no checkpoint line in its last ${TAIL_BYTES} bytes.`);
        return { latest: null, end, file };
      }
      const start = bytes.lastIndexOf(0x0a, stop - 1) + 1;
      if (start === 0 && from > 0) throw new Error(`MCPack: ${CHECKPOINTS_FILE} has a line over ${TAIL_BYTES} bytes.`);
      let value: unknown;
      try {
        value = JSON.parse(bytes.subarray(start, stop).toString('utf8'));
      } catch {
        throw new Error(`MCPack: the last line of ${CHECKPOINTS_FILE} isn't JSON.`);
      }
      const problem = checkpointProblem(value);
      if (problem !== null && !(passLater && laterCheckpointVersion(value) !== undefined)) {
        throw new Error(`MCPack: the last line of ${CHECKPOINTS_FILE} isn't a checkpoint: ${problem}.`);
      }
      if (!untouched(flushedCheckpoints, file)) {
        await flush(handle, 0, true);
        flushedCheckpoints = file;
      }
      return { latest: value as Checkpoint, end, file };
    } finally {
      await handle.close();
    }
  };

  /** Runs `run` in the checkpoint file's turn (its own, so it never waits behind an evidence write). */
  const checkpointTurn = async <T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> => {
    signal.throwIfAborted();
    const key = `${await keyOfDir()}\0${CHECKPOINTS_FILE}`;
    signal.throwIfAborted();
    const release = await takeTurn(key, signal);
    try {
      signal.throwIfAborted();
      return await run();
    } finally {
      release();
    }
  };

  const latest = async (signal: AbortSignal): Promise<Checkpoint | null> => {
    signal.throwIfAborted();
    return (await tail(true))?.latest ?? null;
  };

  const append = async (cp: Checkpoint, signal: AbortSignal): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: 'conflict' }> => {
    signal.throwIfAborted();
    if (doubtful !== undefined) throw inDoubt();
    const found = await tail();
    // Rule 1: the store serves the deployment of the chain it holds (learned from its first append); it reads that
    // from the same latest the chain rule judges against, before anything is written.
    if (found !== null && found.latest !== null && cp.deployment !== found.latest.deployment) throw new Error(OTHER_DEPLOYMENT);
    const verdict = appendVerdict(found?.latest ?? null, cp);
    if (verdict === 'equal') return { ok: true };
    if (verdict === 'conflict') return { ok: false, reason: 'conflict' };
    await io.mkdir(dir, { recursive: true, mode: 0o700 });
    signal.throwIfAborted();
    const handle = await openChecked(checkpointsPath, 'a', 0o600);
    try {
      let file = await handle.stat({ bigint: true });
      // The line follows what was read above, in the file it was read from.
      if (found === null ? file.size > 0n : !untouched(found.file, file)) throw new Error(`MCPack: ${CHECKPOINTS_FILE} was changed or replaced while the sink read it, so nothing was appended.`);
      if (found !== null && BigInt(found.end) < file.size) {
        // An append that never completed, and that no reader answers from: cut it, so the new line starts on a line of its own.
        signal.throwIfAborted();
        await truncate(handle, found.end);
        await flush(handle, found.end, false);
        file = await handle.stat({ bigint: true });
      }
      const before = Number(file.size);
      await writeAll({ handle, bytes: before }, `${canonicalise(cp, { undefinedMembers: 'omit' })}\n`, signal);
      const written = await handle.stat({ bigint: true });
      await flush(handle, before, !untouched(flushedCheckpoints, file));
      flushedCheckpoints = written;
    } finally {
      await handle.close().catch(() => undefined);
    }
    return { ok: true };
  };

  /** One sink call at a time, in order. */
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  };

  /**
   * Close the files, and forget the batch that failed and isn't taken back: from here on they may be another copy's to write to (the
   * module comment, "Several copies"), so nothing in them is this instance's to remove or cut any more.
   */
  const letGo = async (): Promise<void> => {
    await closeCurrent();
    await forgetBatch();
  };

  const closeAll = async (): Promise<void> => {
    await letGo();
    await dropCopy(begun?.copy);
    begun = undefined;
  };

  const checkpoints: CheckpointStore = Object.freeze({
    location: 'local' as const,
    destination: checkpointsDestination,
    // Rule 5: a malformed checkpoint is refused first, before any read, any wait in the queue or any file is made.
    append: async (cp: Checkpoint, signal: AbortSignal) => {
      const problem = checkpointProblem(cp);
      if (problem !== null) throw new Error(`MCPack: the checkpoint store refused a checkpoint that isn't valid: ${problem}.`);
      return serial(() => checkpointTurn(() => append(cp, signal), signal));
    },
    latest: (signal: AbortSignal) => serial(() => latest(signal)),
  });

  const sink: EvidenceSink = Object.freeze({
    name: 'file',
    destination: sinkDestination,
    write: (batch: readonly EvidenceRecord[], signal: AbortSignal) => serial(() => writeInTurn(batch, signal)),
    checkpoints,
    close: () => serial(closeAll),
  });
  /**
   * The startup check (21A-12b; draft §1.4, A-33), run before the drain starts and in both modes: the directory by
   * `lstat` (not a link) and by `fstat` on a descriptor opened `O_RDONLY | O_DIRECTORY | O_NOFOLLOW` (a directory this
   * user owns, no group or other access), then the files the sink would read or append to first, the newest evidence
   * file and `checkpoints.jsonl`, each opened and checked as every later open is. A directory or file that isn't there
   * yet is the sink's to create (0700, 0600). A refusal names the directory or file and stops startup.
   */
  const startupCheck = async (): Promise<void> => {
    try {
      const found = ownFinding(await fsp.lstat(dir), true);
      if (found !== undefined) throw sinkRefusal(dir, found, true);
    } catch (error: unknown) {
      if (errorCode(error) === 'ENOENT') return;
      throw error;
    }
    let handle: FileHandle;
    try {
      handle = await fsp.open(dir, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0));
    } catch (error: unknown) {
      if (isLinkRefusal(error)) throw sinkRefusal(dir, { kind: 'symlink' }, true);
      throw error;
    }
    try {
      const found = ownFinding(await handle.stat(), true);
      if (found !== undefined) throw sinkRefusal(dir, found, true);
    } finally {
      await handle.close();
    }
    const names = (await io.readdir(dir)).filter((name) => EVIDENCE_FILE.test(name)).sort();
    const candidates = [...(names.length === 0 ? [] : [join(dir, names[names.length - 1]!)]), checkpointsPath];
    for (const path of candidates) {
      try {
        await (await openChecked(path, 'r')).close();
      } catch (error: unknown) {
        if (errorCode(error) !== 'ENOENT') throw error;
      }
    }
  };

  // The reopen is a close in turn with the writes: the next write prepares again (the newest file, its torn tail, `held`).
  REOPEN.set(sink, () => serial(letGo));
  DIRECTORIES.set(sink, resolvedDir);
  STARTUP_CHECKS.set(sink, startupCheck);
  return sink;
}
