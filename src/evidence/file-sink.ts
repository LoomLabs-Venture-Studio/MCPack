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
 * - **Idempotent by `evidenceSeq`,** against what its files hold now
 *   (§9.4 rule 3). It skips records at or below the highest the files hold,
 *   once it knows they are the records it holds (next item), so a replay
 *   after a crash duplicates nothing, and neither does a write
 *   after another instance over the same directory wrote: before each write
 *   it checks the newest file's name and size, and reads its tail again when
 *   either changed. Within a process that check and the append that follows
 *   it are one turn taken by every instance over the same directory (its real
 *   path; {@link takeTurn}), so two instances writing at the same moment hold
 *   each record once. Across processes the turn is the drain's lock (below). After a crash, a torn last line (an unacknowledged write)
 *   is cut when the sink next reads it. A batch that doesn't continue what it
 *   holds (only after files were removed by hand) starts a new file, so the
 *   break shows in the file names and in `verifyEvidenceChain`.
 * - **A replay is the same record, not only the same number** (22). After an
 *   accepted truncation, a restored backup or a new journal, the journal's
 *   evidence goes back, and its new records reuse numbers the files hold.
 *   Skipping those would acknowledge evidence the sink never stored. So the
 *   batch's highest record at or below what is held is compared, by `hash`,
 *   with the one held; one comparison is enough, because each record's hash
 *   covers the hash of the record before it, in the batch and in the files.
 *   When they differ, or no file has that record any more, `write` rejects
 *   with an {@link EvidenceNumberError}: nothing of the batch is stored or
 *   acknowledged, and the evidence stays in the journal. The record held last
 *   is known without a read; an older one is found by its file's name, then
 *   by halving that file.
 * - **Checkpoints** (`checkpoints`): `checkpoints.jsonl` in the same
 *   directory, `location: 'local'`, with ADR-004's compare-and-append
 *   (`appendVerdict`, 19-13). Never the off-machine tamper alarm (ADR-001
 *   §4.8): whoever can rewrite the journal can rewrite it too. Instances
 *   over the same directory in one process take turns for the checkpoint
 *   file too (its own turn, apart from the evidence files'); the
 *   check-then-append isn't atomic across processes, where only the drain
 *   duty's holder appends (19-12).
 * - **Several copies** (plan 19-12): only the drain duty's holder sends, and
 *   to a reference file sink (the default or one configured as
 *   `config.evidence.sink`) only while it also holds the duty's lock, so the
 *   files take one appender at a time. The one exception is a local write
 *   that hangs past the journal's close bound at shutdown while another copy
 *   appends (docs/contracts.md §15.1 step 8); a cross-process lock is
 *   Phase 22's. Before it starts sending, the sink is
 *   reopened ({@link fileSinkReopen}); each write also reads again what
 *   another copy appended meanwhile (above).
 * - **Retention** is the operator's: old evidence files may be moved or
 *   deleted, never the newest (the sink appends to it). A replay that ends
 *   in a file moved away is refused (above) until the file is back: skipping
 *   it could lose evidence without a trace, refusing it loses nothing.
 *
 * @since v2.0 (Phase 19)
 */
import { constants } from 'node:fs';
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

/** How much of the newest file's end is read at open: more than any one line (a record is at most 17,408 bytes). */
const TAIL_BYTES = 65_536;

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
 * file has that record any more (module comment). The drain says it on stderr, once.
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
    `MCPack: the evidence file sink in ${escapeForDisplay(dir)} holds another record with evidenceSeq ${evidenceSeq} than the journal sends, ` +
    `so it stored and acknowledged nothing of this batch: ${WENT_BACK}, and its new records reuse numbers the sink's files hold. ` +
    'The evidence stays in the journal, and calls go on until the buffer is full. Stop every copy, move that directory aside and keep it, ' +
    'then start again: see docs/evidence.md, "Accepting the loss".'
  );
}

/** No file has the record of this number, though the files go past it **[DOCUMENTED]**. */
function recordNotHeld(dir: string, evidenceSeq: number): string {
  return (
    `MCPack: the evidence file sink in ${escapeForDisplay(dir)} can't tell whether it held the journal's record with evidenceSeq ${evidenceSeq}: ` +
    'its files go past that number, but none has the record, so it stored and acknowledged nothing of this batch. ' +
    'If old evidence files were moved away, put the one with that record back until the sink has caught up. ' +
    `If ${WENT_BACK}, see docs/evidence.md, "Accepting the loss".`
  );
}

/** The file name for a file starting at `evidenceSeq`. @since v2.0 (Phase 19) */
export function evidenceFileName(evidenceSeq: number): string {
  return `evidence-${String(evidenceSeq).padStart(16, '0')}.jsonl`;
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
  /** Unused since 19-13 (the checkpoint store reads only its file's tail, through `open`); optional so existing seams still fit. */
  readFile?(path: string, encoding: 'utf8'): Promise<string>;
}

/** The flags `r`, `r+` and `a` mean, as numbers, so `O_NOFOLLOW` can be added. */
const NUMERIC_FLAGS: Readonly<Record<string, number>> = {
  r: constants.O_RDONLY,
  'r+': constants.O_RDWR,
  a: constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT,
};

const NODE_IO: FileSinkIo = {
  mkdir: (path, options) => fsp.mkdir(path, options),
  readdir: (path) => fsp.readdir(path),
  open: (path, flags, mode, noFollow) =>
    fsp.open(path, noFollow === true && flags in NUMERIC_FLAGS ? NUMERIC_FLAGS[flags]! | (constants.O_NOFOLLOW ?? 0) : flags, mode),
};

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

/**
 * Write all of `text` to `handle`. A write the kernel cuts short (the disk fills partway; a signal) resolves with the
 * count it wrote, not an error, so the rest is written in further calls; one that takes no bytes throws, so the
 * caller never acknowledges lines that aren't fully in the file.
 */
async function writeAll(handle: FileHandle, text: string): Promise<void> {
  const total = Buffer.byteLength(text, 'utf8');
  let written = 0;
  let bytes: Buffer | undefined;
  while (written < total) {
    // The usual write is one call with the string as it is; a short one continues from the byte it stopped at.
    const { bytesWritten } = bytes === undefined ? await handle.write(text) : await handle.write(bytes, written, total - written);
    if (!(bytesWritten > 0)) throw new Error('MCPack: a write to an evidence file wrote no bytes (the disk may be full).');
    written += bytesWritten;
    if (written < total) bytes ??= Buffer.from(text, 'utf8');
  }
}

/** Each reference file sink's reopen (below), by the sink object: nothing on the frozen public object, no public API. */
const REOPEN = new WeakMap<object, () => Promise<void>>();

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
 * keeps copies from writing a record twice; it stays as a fresh start.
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
   * read or written, as the key file is. A refusal here fails the write that asked; the drain tries again.
   */
  const openChecked = async (path: string, flags: string, mode?: number): Promise<FileHandle> => {
    let handle: FileHandle;
    try {
      handle = await io.open(path, flags, mode, true);
    } catch (error: unknown) {
      if (isLinkRefusal(error)) throw sinkRefusal(path, { kind: 'symlink' }, false);
      throw error;
    }
    let finding: FileFinding | undefined;
    try {
      finding = ownFinding(await handle.stat());
    } catch (error: unknown) {
      await handle.close().catch(() => undefined);
      throw error;
    }
    if (finding !== undefined) {
      await handle.close().catch(() => undefined);
      throw sinkRefusal(path, finding, false);
    }
    return handle;
  };

  /** The highest `evidenceSeq` held, as this instance last read or wrote it; 0 for none. */
  let held = 0;
  /** That record's `hash`; undefined when it wasn't read (nothing held, or an empty newest file). */
  let heldHash: string | undefined;
  /** The newest file, open for appending: its name, and its size as this instance last read or wrote it. */
  let current: { handle: FileHandle; name: string; bytes: number } | undefined;
  let opening: Promise<void> | undefined;
  /** One write at a time (the drain never overlaps them; a direct caller might). */
  let queue: Promise<unknown> = Promise.resolve();

  const closeCurrent = async (): Promise<void> => {
    const open = current;
    current = undefined;
    opening = undefined;
    await open?.handle.close().catch(() => undefined);
  };

  /** Find the newest file, cut a torn last line, and read the highest `evidenceSeq` held. */
  const prepare = async (): Promise<void> => {
    await io.mkdir(dir, { recursive: true, mode: 0o700 });
    const names = (await io.readdir(dir)).filter((name) => EVIDENCE_FILE.test(name)).sort();
    const newest = names[names.length - 1];
    heldHash = undefined;
    if (newest === undefined) {
      held = 0;
      return;
    }
    const path = join(dir, newest);
    const handle = await openChecked(path, 'r+');
    let keep: number;
    try {
      const { size } = await handle.stat();
      /** The last TAIL_BYTES bytes before `end`, and where they start. */
      const windowEnding = async (end: number): Promise<{ readonly from: number; readonly bytes: Buffer }> => {
        const from = Math.max(0, end - TAIL_BYTES);
        const bytes = Buffer.alloc(end - from);
        await handle.read(bytes, 0, bytes.length, from);
        return { from, bytes };
      };
      let { from, bytes: tail } = await windowEnding(size);
      let lastNewline = tail.lastIndexOf(0x0a);
      if (lastNewline < 0 && from > 0) throw new Error(`MCPack: the evidence file ${newest} has no line end in its last ${TAIL_BYTES} bytes.`);
      // Bytes after the last line end are a write the sink never acknowledged.
      keep = from + lastNewline + 1;
      if (keep < size) {
        await handle.truncate(keep);
        await handle.sync();
        // The window was cut with the torn bytes: the last line is judged in the one that now ends the file (a tail
        // of exactly the window's length leaves a window that holds only the line end before the last line).
        ({ from, bytes: tail } = await windowEnding(keep));
        lastNewline = tail.length - 1;
      }
      if (keep === 0) {
        held = Number(EVIDENCE_FILE.exec(newest)![1]) - 1;
      } else {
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
    } finally {
      await handle.close();
    }
    // Appends only (O_APPEND): a write never lands anywhere but the end.
    current = { handle: await openChecked(path, 'a', 0o600), name: newest, bytes: keep };
  };

  /**
   * §9.4 rule 3 (M1): idempotence holds against what the files hold now. Another instance over the same directory
   * (another copy of the deployment; the drain moves between copies) may have written since this one last read or
   * wrote: appended to the newest file, or started a newer one. Both show here, without reading any file: the newest
   * name, from the directory, and its size, from the open handle, against what this instance last knew. Only when
   * either changed is the tail read again (`prepare`, on the next `ready`). Whole lines are only ever appended
   * (O_APPEND) or a torn tail cut, so any change moves the size or the newest name.
   */
  const refresh = async (): Promise<void> => {
    if (opening === undefined) return;
    try {
      const names = (await io.readdir(dir)).filter((name) => EVIDENCE_FILE.test(name)).sort();
      const newest = names[names.length - 1];
      if (current === undefined ? newest === undefined : newest === current.name && (await current.handle.stat()).size === current.bytes) return;
    } catch (error: unknown) {
      await closeCurrent();
      throw error;
    }
    await closeCurrent();
  };

  const ready = (): Promise<void> => {
    opening ??= prepare().catch((error: unknown) => {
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
   * The `hash` of the record `evidenceSeq` in the files, or undefined when none has it. Its file is the last whose
   * name isn't past it; that file's lines rise by one, so halving it finds the line in a few reads of
   * {@link TAIL_BYTES} (several lines each: a record is at most 17,408 bytes).
   */
  const storedHash = async (evidenceSeq: number): Promise<string | undefined> => {
    const names = (await io.readdir(dir)).filter((name) => Number(EVIDENCE_FILE.exec(name)?.[1] ?? Infinity) <= evidenceSeq).sort();
    const name = names[names.length - 1];
    if (name === undefined) return undefined;
    const handle = await openChecked(join(dir, name), 'r');
    try {
      const parse = (line: string): { readonly evidenceSeq?: unknown; readonly hash?: unknown } => {
        try {
          return Object(JSON.parse(line)) as { readonly evidenceSeq?: unknown };
        } catch {
          throw new Error(`MCPack: a line of the evidence file ${name} isn't JSON.`);
        }
      };
      // The line starts at `low` or later, and before `high`. A line starts at `low`.
      let low = 0;
      let high = (await handle.stat()).size;
      const window = Buffer.alloc(TAIL_BYTES);
      while (low < high) {
        const from = Math.max(low, Math.floor((low + high - TAIL_BYTES) / 2));
        const { bytesRead } = await handle.read(window, 0, TAIL_BYTES, from);
        const bytes = window.subarray(0, bytesRead);
        const start = from === low ? 0 : bytes.indexOf(0x0a) + 1;
        const end = bytes.lastIndexOf(0x0a);
        if (end < start) return undefined;
        const lines = bytes.subarray(start, end).toString('utf8').split('\n');
        const first = parse(lines[0]!).evidenceSeq;
        const last = parse(lines[lines.length - 1]!).evidenceSeq;
        if (typeof first !== 'number' || typeof last !== 'number') return undefined;
        if (evidenceSeq > last) low = from + end + 1;
        else if (evidenceSeq < first) high = from === low ? low : from + start;
        else {
          const found = parse(lines[evidenceSeq - first] ?? 'null');
          return found.evidenceSeq === evidenceSeq && typeof found.hash === 'string' ? found.hash : undefined;
        }
      }
      return undefined;
    } finally {
      await handle.close();
    }
  };

  /** Refuse a batch whose records at or below what is held aren't the ones held (module comment): its highest tells. */
  const checkReplay = async (batch: readonly EvidenceRecord[]): Promise<void> => {
    let at = batch.length - 1;
    while (at >= 0 && batch[at]!.evidenceSeq > held) at -= 1;
    const record = batch[at];
    if (record === undefined) return;
    const { evidenceSeq } = record;
    const stored = (evidenceSeq === held ? heldHash : undefined) ?? (await storedHash(evidenceSeq));
    if (stored === undefined) throw new EvidenceNumberError(recordNotHeld(resolvedDir, evidenceSeq));
    if (stored !== record.hash) throw new EvidenceNumberError(otherRecordHeld(resolvedDir, evidenceSeq));
  };

  const writeBatch = async (batch: readonly EvidenceRecord[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }> => {
    await refresh();
    await ready();
    await checkReplay(batch);
    let last = held;
    let lastHash = heldHash;
    let text = '';
    let created = false;
    try {
      for (const record of batch) {
        const seq = record.evidenceSeq;
        if (seq <= last) continue;
        const line = `${JSON.stringify(record)}\n`;
        const bytes = Buffer.byteLength(line, 'utf8');
        // Only the next record continues the open file: an emptied first file (its one line torn) holds 0, and a
        // batch starting past 1 goes to a file of its own, named for its first record (§1).
        const continues = seq === last + 1;
        if (current === undefined || !continues || (current.bytes > 0 && current.bytes + bytes > maxFileBytes)) {
          // Finish the file (written and fsynced) before the next one starts.
          if (current !== undefined) {
            if (text !== '') await writeAll(current.handle, text);
            await current.handle.sync();
            await current.handle.close();
            current = undefined;
          }
          text = '';
          current = { handle: await openChecked(join(dir, evidenceFileName(seq)), 'a', 0o600), name: evidenceFileName(seq), bytes: 0 };
          created = true;
        }
        text += line;
        current.bytes += bytes;
        last = seq;
        lastHash = record.hash;
      }
      if (last === held) return { ackedThroughSeq: held };
      if (text !== '') await writeAll(current!.handle, text);
      await current!.handle.sync();
      if (created) await syncDir(io, dir);
    } catch (error: unknown) {
      // Reopen next time: the newest file's torn tail is cut then.
      await closeCurrent();
      throw error;
    }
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

  const checkpointsPath = join(dir, CHECKPOINTS_FILE);

  // Rule 5's refusals (draft §2.3; B-20-7) are fixed texts: never a key or value of the checkpoint refused
  // (checkpointProblem's answers are fixed too). Neither is `ok` or `conflict`, which keeps one meaning: a stale view.
  const OTHER_DEPLOYMENT = "MCPack: the checkpoint store holds another deployment's chain, so it refused this checkpoint.";

  /**
   * The last complete line and where the file's complete lines end; null when the file is missing or holds none.
   * With `passLater`, a last line of a later checkpoint version (§2.4) is returned as it is, whatever its shape, for
   * startup to refuse by name: only `latest` passes it; `append` refuses it, since it can't judge a successor.
   */
  const tail = async (passLater = false): Promise<{ readonly latest: Checkpoint | null; readonly end: number; readonly size: number } | null> => {
    let handle: FileHandle;
    try {
      handle = await openChecked(checkpointsPath, 'r');
    } catch (error: unknown) {
      if (errorCode(error) === 'ENOENT') return null;
      throw error;
    }
    try {
      const { size } = await handle.stat();
      const from = Math.max(0, size - TAIL_BYTES);
      const bytes = Buffer.alloc(size - from);
      await handle.read(bytes, 0, bytes.length, from);
      const lastNewline = bytes.lastIndexOf(0x0a);
      const end = from + lastNewline + 1;
      // The last non-empty complete line (blank lines hold no checkpoint).
      let stop = lastNewline;
      while (stop > 0 && bytes[stop - 1] === 0x0a) stop -= 1;
      if (stop <= 0) {
        if (from > 0) throw new Error(`MCPack: ${CHECKPOINTS_FILE} has no checkpoint line in its last ${TAIL_BYTES} bytes.`);
        return { latest: null, end, size };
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
      return { latest: value as Checkpoint, end, size };
    } finally {
      await handle.close();
    }
  };

  /** One append, taking the checkpoint file's turn (its own, so it never waits behind an evidence write). */
  const appendInTurn = async (cp: Checkpoint, signal: AbortSignal): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: 'conflict' }> => {
    signal.throwIfAborted();
    const key = `${await keyOfDir()}\0${CHECKPOINTS_FILE}`;
    signal.throwIfAborted();
    const release = await takeTurn(key, signal);
    try {
      signal.throwIfAborted();
      return await append(cp, signal);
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
    const found = await tail();
    // Rule 1: the store serves the deployment of the chain it holds (learned from its first append); it reads that
    // from the same latest the chain rule judges against, before anything is written.
    if (found !== null && found.latest !== null && cp.deployment !== found.latest.deployment) throw new Error(OTHER_DEPLOYMENT);
    const verdict = appendVerdict(found?.latest ?? null, cp);
    if (verdict === 'equal') return { ok: true };
    if (verdict === 'conflict') return { ok: false, reason: 'conflict' };
    await io.mkdir(dir, { recursive: true, mode: 0o700 });
    if (found !== null && found.end < found.size) {
      // An append that never completed: cut it, so the new line starts on a line of its own.
      const torn = await openChecked(checkpointsPath, 'r+');
      try {
        await torn.truncate(found.end);
        await torn.sync();
      } finally {
        await torn.close();
      }
    }
    const handle = await openChecked(checkpointsPath, 'a', 0o600);
    try {
      await writeAll(handle, `${canonicalise(cp, { undefinedMembers: 'omit' })}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (found === null) await syncDir(io, dir);
    return { ok: true };
  };

  /** One sink call at a time, in order. */
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  };

  const checkpoints: CheckpointStore = Object.freeze({
    location: 'local' as const,
    destination: checkpointsDestination,
    // Rule 5: a malformed checkpoint is refused first, before any read, any wait in the queue or any file is made.
    append: async (cp: Checkpoint, signal: AbortSignal) => {
      const problem = checkpointProblem(cp);
      if (problem !== null) throw new Error(`MCPack: the checkpoint store refused a checkpoint that isn't valid: ${problem}.`);
      return serial(() => appendInTurn(cp, signal));
    },
    latest: (signal: AbortSignal) => serial(() => latest(signal)),
  });

  const sink: EvidenceSink = Object.freeze({
    name: 'file',
    destination: sinkDestination,
    write: (batch: readonly EvidenceRecord[], signal: AbortSignal) => serial(() => writeInTurn(batch, signal)),
    checkpoints,
    close: () => serial(closeCurrent),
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
  REOPEN.set(sink, () => serial(closeCurrent));
  DIRECTORIES.set(sink, resolvedDir);
  STARTUP_CHECKS.set(sink, startupCheck);
  return sink;
}
