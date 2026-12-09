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
 * - **Durable before acknowledged.** A batch's lines are written and the file
 *   fsynced (and the directory, when a file was created) before `write`
 *   resolves; a file is fsynced before the next one is started.
 * - **Idempotent by `evidenceSeq`.** It skips records at or below the
 *   highest it holds, so a replay after a crash duplicates nothing. After a
 *   crash, a torn last line (an unacknowledged write) is cut when the sink
 *   next opens. A batch that doesn't continue what it holds (only after
 *   files were removed by hand) starts a new file, so the break shows in the
 *   file names and in `verifyEvidenceChain`.
 * - **Checkpoints** (`checkpoints`): `checkpoints.jsonl` in the same
 *   directory, `location: 'local'`. Never the off-machine tamper alarm
 *   (ADR-001 §4.8): whoever can rewrite the journal can rewrite it too.
 * - **Retention** is the operator's: old evidence files may be moved or
 *   deleted, never the newest (the sink appends to it).
 *
 * @since v2.0 (Phase 19)
 */
import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { canonicalJson } from '../journal/format.js';
import { describeValue } from '../roles.js';
import type { EvidenceRecord } from '../state/store.js';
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

/** Evidence file names (§1): `evidence-` and the first record's `evidenceSeq` in 16 digits. */
const EVIDENCE_FILE = /^evidence-(\d{16})\.jsonl$/;

/** How much of the newest file's end is read at open: more than any one line (a record is at most 17,408 bytes). */
const TAIL_BYTES = 65_536;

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
  open(path: string, flags: string, mode?: number): Promise<FileHandle>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
}

const NODE_IO: FileSinkIo = {
  mkdir: (path, options) => fsp.mkdir(path, options),
  readdir: (path) => fsp.readdir(path),
  open: (path, flags, mode) => fsp.open(path, flags, mode),
  readFile: (path, encoding) => fsp.readFile(path, encoding),
};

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

  /** The highest `evidenceSeq` held; 0 for none. */
  let held = 0;
  /** The newest file, open for appending. */
  let current: { handle: FileHandle; bytes: number } | undefined;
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
    if (newest === undefined) {
      held = 0;
      return;
    }
    const path = join(dir, newest);
    const handle = await io.open(path, 'r+');
    let keep: number;
    try {
      const { size } = await handle.stat();
      const from = Math.max(0, size - TAIL_BYTES);
      const tail = Buffer.alloc(size - from);
      await handle.read(tail, 0, tail.length, from);
      const lastNewline = tail.lastIndexOf(0x0a);
      if (lastNewline < 0 && from > 0) throw new Error(`MCPack: the evidence file ${newest} has no line end in its last ${TAIL_BYTES} bytes.`);
      // Bytes after the last line end are a write the sink never acknowledged.
      keep = from + lastNewline + 1;
      if (keep < size) {
        await handle.truncate(keep);
        await handle.sync();
      }
      if (keep === 0) {
        held = Number(EVIDENCE_FILE.exec(newest)![1]) - 1;
      } else {
        const start = tail.lastIndexOf(0x0a, lastNewline - 1) + 1;
        if (start === 0 && from > 0) throw new Error(`MCPack: the evidence file ${newest} has a line over ${TAIL_BYTES} bytes.`);
        const last = JSON.parse(tail.subarray(start, lastNewline).toString('utf8')) as { evidenceSeq?: unknown };
        if (typeof last.evidenceSeq !== 'number' || !Number.isSafeInteger(last.evidenceSeq)) {
          throw new Error(`MCPack: the last line of the evidence file ${newest} has no evidenceSeq.`);
        }
        held = last.evidenceSeq;
      }
    } finally {
      await handle.close();
    }
    // Appends only (O_APPEND): a write never lands anywhere but the end.
    current = { handle: await io.open(path, 'a', 0o600), bytes: keep };
  };

  const ready = (): Promise<void> => {
    opening ??= prepare().catch((error: unknown) => {
      opening = undefined;
      throw error;
    });
    return opening;
  };

  const writeBatch = async (batch: readonly EvidenceRecord[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }> => {
    signal.throwIfAborted();
    await ready();
    let last = held;
    let text = '';
    let created = false;
    try {
      for (const record of batch) {
        const seq = record.evidenceSeq;
        if (seq <= last) continue;
        const line = `${JSON.stringify(record)}\n`;
        const bytes = Buffer.byteLength(line, 'utf8');
        const continues = last === 0 || seq === last + 1;
        if (current === undefined || !continues || (current.bytes > 0 && current.bytes + bytes > maxFileBytes)) {
          // Finish the file (written and fsynced) before the next one starts.
          if (current !== undefined) {
            if (text !== '') await current.handle.write(text);
            await current.handle.sync();
            await current.handle.close();
            current = undefined;
          }
          text = '';
          current = { handle: await io.open(join(dir, evidenceFileName(seq)), 'a', 0o600), bytes: 0 };
          created = true;
        }
        text += line;
        current.bytes += bytes;
        last = seq;
      }
      if (last === held) return { ackedThroughSeq: held };
      if (text !== '') await current!.handle.write(text);
      await current!.handle.sync();
      if (created) await syncDir(io, dir);
    } catch (error: unknown) {
      // Reopen next time: the newest file's torn tail is cut then.
      await closeCurrent();
      throw error;
    }
    held = last;
    return { ackedThroughSeq: held };
  };

  // ─── The local checkpoint store (§6.3; ADR-004 CheckpointStore) ──────────

  const checkpointsPath = join(dir, CHECKPOINTS_FILE);

  const latest = async (signal: AbortSignal): Promise<Checkpoint | null> => {
    signal.throwIfAborted();
    let text: string;
    try {
      text = await io.readFile(checkpointsPath, 'utf8');
    } catch (error: unknown) {
      if (errorCode(error) === 'ENOENT') return null;
      throw error;
    }
    const lines = text.split('\n').filter((line) => line !== '');
    return lines.length === 0 ? null : (JSON.parse(lines[lines.length - 1]!) as Checkpoint);
  };

  /** The digest a checkpoint's successor names in `prev`: its canonical JSON in its own setting's method. */
  const digestOf = (cp: Checkpoint): string => `${cp.setting.alg}:${createHash(cp.setting.alg).update(canonicalJson(cp), 'utf8').digest('hex')}`;

  const append = async (cp: Checkpoint, signal: AbortSignal): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: 'conflict' }> => {
    const top = await latest(signal);
    const line = canonicalJson(cp);
    if (top !== null && canonicalJson(top) === line) return { ok: true };
    const extends_ = top === null ? cp.prev === null : cp.prev === digestOf(top) && cp.seq > top.seq && cp.evidenceSeq >= top.evidenceSeq;
    if (!extends_) return { ok: false, reason: 'conflict' };
    await io.mkdir(dir, { recursive: true, mode: 0o700 });
    const handle = await io.open(checkpointsPath, 'a', 0o600);
    try {
      await handle.write(`${line}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (top === null) await syncDir(io, dir);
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
    append: (cp: Checkpoint, signal: AbortSignal) => serial(() => append(cp, signal)),
    latest: (signal: AbortSignal) => serial(() => latest(signal)),
  });

  return Object.freeze({
    name: 'file',
    write: (batch: readonly EvidenceRecord[], signal: AbortSignal) => serial(() => writeBatch(batch, signal)),
    checkpoints,
    close: () => serial(closeCurrent),
  });
}
