/**
 * In-process fault injection for the journal's file operations (D-19-35,
 * plan 19-03): wraps a {@link RawFs} (the real one by default) so tests can
 * make single calls fail the way a full or broken disk does, and count the
 * calls that reach it.
 *
 * Faults are queued per operation and each one is used by one call:
 * - `shortWrite(n)`: the next write writes at most `n` bytes (really, to the
 *   file) and reports `n`;
 * - `zeroWrite()`: the next write writes nothing and reports 0;
 * - `fail(op, code)`: the next call of `op` fails with a Node-style error
 *   (`ENOSPC`, `EFBIG`, `EIO`, …) and doesn't reach the disk.
 *
 * Also:
 * - `calls` counts the calls that reached this layer, per operation (`fsync`
 *   included, so a test can prove there was no second one);
 * - `fsynced` lists the path of every `fsync`ed descriptor, in order (a
 *   directory's path for `fsyncDir`);
 * - `before(op, fn)` runs `fn` before every call of `op` (to advance a fake
 *   clock, or race another creator);
 * - `statfsType(type)` makes `statfs` report that `f_type`.
 */
import type { StatsFs } from 'node:fs';
import { nodeRawFs, type RawFs } from '../../src/journal/fileops.js';

export type RawOp = keyof RawFs;

type WriteFault = { readonly kind: 'short'; readonly bytes: number } | { readonly kind: 'zero' } | { readonly kind: 'error'; readonly code: string };

export interface FaultFs {
  /** Pass this to `createFileOps`. */
  readonly raw: RawFs;
  /** Calls per operation that reached this layer, faulty ones included. */
  readonly calls: Readonly<Record<RawOp, number>>;
  /** The path of every `fsync`ed descriptor, in order. */
  readonly fsynced: readonly string[];
  /** The next write writes at most `bytes` bytes. */
  shortWrite(bytes: number): FaultFs;
  /** The next write writes nothing and reports 0. */
  zeroWrite(): FaultFs;
  /** The next call of `op` fails with `code` without reaching the disk. */
  fail(op: RawOp, code: string): FaultFs;
  /** Runs before every call of `op`. */
  before(op: RawOp, hook: (...args: unknown[]) => void | Promise<void>): FaultFs;
  /** `statfs` reports this `f_type` (and the real values otherwise). */
  statfsType(type: number): FaultFs;
}

/** A Node-style system error. */
export function sysError(code: string, syscall: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: injected fault, ${syscall}`), { code, syscall });
}

const OPS: readonly RawOp[] = [
  'open', 'close', 'write', 'read', 'fsync', 'ftruncate', 'link', 'rename', 'unlink', 'mkdir', 'chmod', 'stat', 'lstat', 'statfs',
];

export function faultFs(base: RawFs = nodeRawFs): FaultFs {
  const calls = Object.fromEntries(OPS.map((op) => [op, 0])) as Record<RawOp, number>;
  const fsynced: string[] = [];
  const paths = new Map<number, string>();
  const writeFaults: WriteFault[] = [];
  const failures = new Map<RawOp, string[]>();
  const hooks = new Map<RawOp, ((...args: unknown[]) => void | Promise<void>)[]>();
  let fsType: number | null = null;

  /** Counts the call, runs the hooks, and throws a queued failure (except for writes, handled in `write`). */
  const enter = async (op: RawOp, args: unknown[]): Promise<void> => {
    calls[op]++;
    for (const hook of hooks.get(op) ?? []) await hook(...args);
    const code = failures.get(op)?.shift();
    if (code !== undefined) throw sysError(code, op);
  };

  const raw: RawFs = {
    async open(path, flags, mode) {
      await enter('open', [path, flags, mode]);
      const fd = await base.open(path, flags, mode);
      paths.set(fd, path);
      return fd;
    },
    async close(fd) {
      await enter('close', [fd]);
      await base.close(fd);
      paths.delete(fd);
    },
    async write(fd, buffer, offset, length, position) {
      await enter('write', [fd, buffer, offset, length, position]);
      const fault = writeFaults.shift();
      if (fault?.kind === 'error') throw sysError(fault.code, 'write');
      if (fault?.kind === 'zero') return 0;
      const n = fault?.kind === 'short' ? Math.min(fault.bytes, length) : length;
      return base.write(fd, buffer, offset, n, position);
    },
    async read(fd, buffer, offset, length, position) {
      await enter('read', [fd, buffer, offset, length, position]);
      return base.read(fd, buffer, offset, length, position);
    },
    async fsync(fd) {
      await enter('fsync', [fd]);
      await base.fsync(fd);
      fsynced.push(paths.get(fd) ?? `fd ${fd}`);
    },
    async ftruncate(fd, length) {
      await enter('ftruncate', [fd, length]);
      await base.ftruncate(fd, length);
    },
    async link(existingPath, newPath) {
      await enter('link', [existingPath, newPath]);
      await base.link(existingPath, newPath);
    },
    async rename(oldPath, newPath) {
      await enter('rename', [oldPath, newPath]);
      await base.rename(oldPath, newPath);
    },
    async unlink(path) {
      await enter('unlink', [path]);
      await base.unlink(path);
    },
    async mkdir(path, mode) {
      await enter('mkdir', [path, mode]);
      await base.mkdir(path, mode);
    },
    async chmod(path, mode) {
      await enter('chmod', [path, mode]);
      await base.chmod(path, mode);
    },
    async stat(path) {
      await enter('stat', [path]);
      return base.stat(path);
    },
    async lstat(path) {
      await enter('lstat', [path]);
      return base.lstat(path);
    },
    async statfs(path) {
      await enter('statfs', [path]);
      const real = await base.statfs(path);
      return fsType === null ? real : ({ ...real, type: fsType } as StatsFs);
    },
  };

  const self: FaultFs = {
    raw,
    calls,
    fsynced,
    shortWrite(bytes) {
      writeFaults.push({ kind: 'short', bytes });
      return self;
    },
    zeroWrite() {
      writeFaults.push({ kind: 'zero' });
      return self;
    },
    fail(op, code) {
      if (op === 'write') writeFaults.push({ kind: 'error', code });
      else failures.set(op, [...(failures.get(op) ?? []), code]);
      return self;
    },
    before(op, hook) {
      hooks.set(op, [...(hooks.get(op) ?? []), hook]);
      return self;
    },
    statfsType(type) {
      fsType = type;
      return self;
    },
  };
  return self;
}
