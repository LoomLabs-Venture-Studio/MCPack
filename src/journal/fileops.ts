/**
 * The journal's file operations (ADR-001 §4.4 "All bytes or fail closed";
 * R-13; plan 19-03).
 *
 * Two layers:
 * - {@link RawFs}: one system call per method and no policy. The real one is
 *   {@link nodeRawFs}. Tests wrap it with injected faults
 *   (`test/support/fault-fs.ts`, D-19-35), so the policy below runs unchanged
 *   against short writes, `ENOSPC`, `EIO` and failing `fsync`s.
 * - {@link createFileOps}: the policy.
 *   - `appendAt` writes every byte, continuing a short write from where it
 *     stopped (F-2).
 *   - An append that can't write every byte enters the **failed state**: a
 *     zero-byte write, or any write error (`ENOSPC`, `EFBIG`, `EIO`, …).
 *   - So does any error from `fsync` or `fsyncDir`, and `fsync` is never
 *     retried: after a failure no call reaches the disk again. An
 *     `ftruncate` error fails it too, since the file's length is then unknown.
 *   - In the failed state every call rejects with {@link JournalFailedError},
 *     whose `failure` says what failed first. A call already in flight
 *     rejects when it resumes, so nothing is acknowledged after the failure.
 *     Leaving the failed state means a restart with recovery (ADR-001 §4.5).
 *
 * This module never acknowledges anything: the writer acknowledges a batch
 * only after `appendAt` and then `fsync` both resolved (ADR-001 §4.4).
 *
 * Nothing here opens the lock directory (red team RT-17): the lock module,
 * `locks.ts`, is its only opener.
 *
 * @since v2.0 (Phase 19)
 */
import * as fs from 'node:fs';

/**
 * One system call per method, with no retries and no policy. Positions,
 * offsets and lengths are in bytes. Errors are Node's (`code` is the errno
 * name).
 *
 * @since v2.0 (Phase 19)
 */
export interface RawFs {
  open(path: string, flags: fs.OpenMode, mode?: number): Promise<number>;
  close(fd: number): Promise<void>;
  /** One `write` at `position`; resolves with the bytes written, which may be fewer than `length`. */
  write(fd: number, buffer: Uint8Array, offset: number, length: number, position: number): Promise<number>;
  /** One `read` at `position`; resolves with the bytes read, 0 at the end of the file. */
  read(fd: number, buffer: Uint8Array, offset: number, length: number, position: number): Promise<number>;
  fsync(fd: number): Promise<void>;
  ftruncate(fd: number, length: number): Promise<void>;
  link(existingPath: string, newPath: string): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  unlink(path: string): Promise<void>;
  /** Creates one directory (not its parents). */
  mkdir(path: string, mode: number): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  stat(path: string): Promise<fs.Stats>;
  lstat(path: string): Promise<fs.Stats>;
  statfs(path: string): Promise<fs.StatsFs>;
}

/** Adapts a Node callback call to a promise. */
function call<T>(run: (done: (err: NodeJS.ErrnoException | null, value: T) => void) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    run((err, value) => (err ? reject(err) : resolve(value)));
  });
}

/**
 * The real {@link RawFs}, on `node:fs`.
 *
 * @since v2.0 (Phase 19)
 */
export const nodeRawFs: RawFs = Object.freeze({
  open: (path: string, flags: fs.OpenMode, mode?: number) => call<number>((done) => fs.open(path, flags, mode, done)),
  close: (fd: number) => call<void>((done) => fs.close(fd, (err) => done(err, undefined))),
  write: (fd: number, buffer: Uint8Array, offset: number, length: number, position: number) =>
    call<number>((done) => fs.write(fd, buffer, offset, length, position, (err, written) => done(err, written))),
  read: (fd: number, buffer: Uint8Array, offset: number, length: number, position: number) =>
    call<number>((done) => fs.read(fd, buffer, offset, length, position, (err, bytesRead) => done(err, bytesRead))),
  fsync: (fd: number) => call<void>((done) => fs.fsync(fd, (err) => done(err, undefined))),
  ftruncate: (fd: number, length: number) => call<void>((done) => fs.ftruncate(fd, length, (err) => done(err, undefined))),
  link: (existingPath: string, newPath: string) => call<void>((done) => fs.link(existingPath, newPath, (err) => done(err, undefined))),
  rename: (oldPath: string, newPath: string) => call<void>((done) => fs.rename(oldPath, newPath, (err) => done(err, undefined))),
  unlink: (path: string) => call<void>((done) => fs.unlink(path, (err) => done(err, undefined))),
  mkdir: (path: string, mode: number) => call<void>((done) => fs.mkdir(path, { mode }, (err) => done(err, undefined))),
  chmod: (path: string, mode: number) => call<void>((done) => fs.chmod(path, mode, (err) => done(err, undefined))),
  stat: (path: string) => call<fs.Stats>((done) => fs.stat(path, done)),
  lstat: (path: string) => call<fs.Stats>((done) => fs.lstat(path, done)),
  statfs: (path: string) => call<fs.StatsFs>((done) => fs.statfs(path, done)),
});

/**
 * What put a {@link FileOps} into the failed state: the first failure only.
 *
 * @since v2.0 (Phase 19)
 */
export interface JournalFailure {
  /** The operation that failed. */
  readonly op: 'write' | 'fsync' | 'fsyncDir' | 'ftruncate';
  /** The error's code (`ENOSPC`, `EIO`, …), or `ZERO_WRITE` for a write that wrote nothing. */
  readonly code: string;
  /** The underlying error's message. */
  readonly message: string;
}

/**
 * Every call of a failed {@link FileOps} rejects with this error, including
 * the call that failed it.
 *
 * @since v2.0 (Phase 19)
 */
export class JournalFailedError extends Error {
  readonly code = 'MCPACK_JOURNAL_FAILED';
  readonly failure: JournalFailure;

  constructor(failure: JournalFailure, options?: { cause?: unknown }) {
    super(
      `MCPack: the journal failed (${failure.op}: ${failure.code}); nothing more is written or acknowledged until a restart.`,
      options,
    );
    this.name = 'JournalFailedError';
    this.failure = failure;
  }
}

/**
 * The journal's file operations, with the all-bytes write path and the
 * failed state (module comment).
 *
 * @since v2.0 (Phase 19)
 */
export interface FileOps {
  /** `'failed'` from the first failure on, until the process restarts. */
  readonly state: 'ok' | 'failed';
  /** Why it failed; `null` while `state` is `'ok'`. */
  readonly failure: JournalFailure | null;
  open(path: string, flags: fs.OpenMode, mode?: number): Promise<number>;
  close(fd: number): Promise<void>;
  /**
   * Writes all of `data` at `position`, continuing short writes. Resolves
   * only when every byte was written; otherwise the failed state. Not durable
   * until {@link FileOps.fsync} resolves.
   */
  appendAt(fd: number, data: Uint8Array, position: number): Promise<void>;
  /** Reads into `buffer` from `position` until it is full or the file ends; resolves with the bytes read. */
  readAt(fd: number, buffer: Uint8Array, position: number): Promise<number>;
  /** `fsync(fd)`. Any error enters the failed state; it is never retried. */
  fsync(fd: number): Promise<void>;
  /** Opens the directory, `fsync`s it and closes it, so a create, link or rename in it is durable. Any error enters the failed state. */
  fsyncDir(dir: string): Promise<void>;
  /** Any error enters the failed state. */
  ftruncate(fd: number, length: number): Promise<void>;
  link(existingPath: string, newPath: string): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  unlink(path: string): Promise<void>;
  mkdir(path: string, mode: number): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  stat(path: string): Promise<fs.Stats>;
  lstat(path: string): Promise<fs.Stats>;
  statfs(path: string): Promise<fs.StatsFs>;
}

/** Opening a directory for `fsync`: read-only, and it must be a directory. */
const DIR_FLAGS = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY;

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'UNKNOWN';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The journal's {@link FileOps} over `raw` ({@link nodeRawFs} by default;
 * tests pass a faulty one).
 *
 * @since v2.0 (Phase 19)
 */
export function createFileOps(raw: RawFs = nodeRawFs): FileOps {
  let failure: JournalFailure | null = null;
  let failedError: JournalFailedError | null = null;

  /** Rejects every call once failed, before it starts and again when it resumes. */
  const guard = (): void => {
    if (failedError !== null) throw failedError;
  };

  /** Enters the failed state (the first failure wins) and returns the error to throw. */
  const fail = (op: JournalFailure['op'], err: unknown): JournalFailedError => {
    if (failedError === null) {
      failure = Object.freeze({ op, code: errorCode(err), message: errorMessage(err) });
      failedError = new JournalFailedError(failure, { cause: err });
    }
    return failedError;
  };

  /** A plain call: rejected once failed, its own errors passed through unchanged. */
  const plain = async <T>(run: () => Promise<T>): Promise<T> => {
    guard();
    const value = await run();
    guard();
    return value;
  };

  /** A call whose error enters the failed state. */
  const failing = async <T>(op: JournalFailure['op'], run: () => Promise<T>): Promise<T> => {
    guard();
    let value: T;
    try {
      value = await run();
    } catch (err) {
      throw fail(op, err);
    }
    guard();
    return value;
  };

  return {
    get state() {
      return failure === null ? 'ok' : 'failed';
    },
    get failure() {
      return failure;
    },

    open: (path, flags, mode) => plain(() => raw.open(path, flags, mode)),
    close: (fd) => plain(() => raw.close(fd)),

    async appendAt(fd, data, position) {
      guard();
      let done = 0;
      while (done < data.length) {
        let written: number;
        try {
          written = await raw.write(fd, data, done, data.length - done, position + done);
        } catch (err) {
          throw fail('write', err);
        }
        guard();
        if (written <= 0) {
          throw fail('write', Object.assign(new Error(`a write at byte ${position + done} wrote nothing`), { code: 'ZERO_WRITE' }));
        }
        done += written;
      }
    },

    async readAt(fd, buffer, position) {
      guard();
      let done = 0;
      while (done < buffer.length) {
        const n = await raw.read(fd, buffer, done, buffer.length - done, position + done);
        guard();
        if (n === 0) break;
        done += n;
      }
      return done;
    },

    fsync: (fd) => failing('fsync', () => raw.fsync(fd)),

    fsyncDir: (dir) =>
      failing('fsyncDir', async () => {
        const fd = await raw.open(dir, DIR_FLAGS);
        try {
          await raw.fsync(fd);
        } catch (err) {
          // The fsync error is the failure to report, not a close error after it.
          await raw.close(fd).catch(() => undefined);
          throw err;
        }
        await raw.close(fd);
      }),

    ftruncate: (fd, length) => failing('ftruncate', () => raw.ftruncate(fd, length)),
    link: (existingPath, newPath) => plain(() => raw.link(existingPath, newPath)),
    rename: (oldPath, newPath) => plain(() => raw.rename(oldPath, newPath)),
    unlink: (path) => plain(() => raw.unlink(path)),
    mkdir: (path, mode) => plain(() => raw.mkdir(path, mode)),
    chmod: (path, mode) => plain(() => raw.chmod(path, mode)),
    stat: (path) => plain(() => raw.stat(path)),
    lstat: (path) => plain(() => raw.lstat(path)),
    statfs: (path) => plain(() => raw.statfs(path)),
  };
}
