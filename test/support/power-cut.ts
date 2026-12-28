/**
 * A disk that loses what wasn't fsynced (Phase 22, evidence durability): the journal's {@link RawFs} and the file
 * sink's `FileSinkIo` over the real file system, with a second account beside it of what a power cut would leave.
 *
 * - A file's bytes are on the disk once an fsync that began after they were written succeeded; a name (a create, link,
 *   rename or unlink) once an fsync of its directory did. {@link PowerCut.cut} is all of that at one moment, and
 *   {@link PowerCut.restore} writes it out as a directory to start from. The strictest cut: nothing else survives.
 * - A failed fsync drops the bytes it was to write, as Linux does: the file still reads as written, a later fsync
 *   doesn't write them, and says so only through a descriptor that was open when it failed. Only bytes written again
 *   can reach the disk after that.
 *
 * Each {@link PowerCut.view} is one process: its fsyncs can be held or made to fail, and `kill` stops it where it is.
 */
import { mkdirSync, readdirSync, readFileSync, statSync, fstatSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type { FileSinkIo } from '../../src/evidence/file-sink.js';
import { nodeRawFs } from '../../src/journal/fileops.js';
import type { RawFs } from '../../src/journal/fileops.js';
import { sysError } from './fault-fs.js';

interface Inode {
  live: Buffer;
  disk: Buffer;
  dirty: [number, number][];
  /** How often an fsync of it failed. */
  errors: number;
}

export type Image = ReadonlyMap<string, ReadonlyMap<string, Buffer>>;

/** One process's file system. */
export interface DiskView {
  readonly raw: RawFs;
  readonly io: FileSinkIo;
  /** Successful fsyncs, by path, in order. */
  readonly synced: string[];
  /** Descriptors closed while an fsync ran on them: their number may be another file's by the time it does. */
  readonly closedUnderSync: string[];
  /** Every later fsync of a path that ends with `suffix` waits; `reached` resolves once one does. */
  hold(suffix: string): { readonly reached: Promise<void>; release(): void };
  /** The next fsync of a path that ends with `suffix` fails with EIO. */
  failSync(suffix: string): void;
  /** Every call from now on fails and changes nothing, a held fsync included; resolves once those in flight ended, as a process ends. */
  kill(): Promise<void>;
}

export class PowerCut {
  readonly #inodes = new Map<number, Inode>();
  readonly #names = new Map<string, Map<string, Inode>>();

  constructor(dirs: readonly string[]) {
    for (const dir of dirs) this.#names.set(dir, this.#listed(dir));
  }

  #inode(path: string, created: boolean): Inode {
    const { ino } = statSync(path);
    let inode = created ? undefined : this.#inodes.get(ino);
    if (inode === undefined) {
      const live = readFileSync(path);
      inode = { live, disk: created ? Buffer.alloc(0) : live, dirty: [], errors: 0 };
      this.#inodes.set(ino, inode);
    }
    return inode;
  }

  #listed(dir: string): Map<string, Inode> {
    const names = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile());
    return new Map(names.map(({ name }) => [name, this.#inode(join(dir, name), false)]));
  }

  /** What the disk holds now. */
  cut(): Image {
    return new Map([...this.#names].map(([dir, names]) => [dir, new Map([...names].map(([name, inode]) => [name, Buffer.from(inode.disk)]))]));
  }

  /** `dir` as `image` has it, written to `to`. */
  static restore(image: Image, dir: string, to: string): string {
    mkdirSync(to, { recursive: true, mode: 0o700 });
    for (const [name, bytes] of image.get(dir) ?? []) writeFileSync(join(to, name), bytes, { mode: 0o600 });
    return to;
  }

  view(): DiskView {
    let dead = false;
    let die!: (error: Error) => void;
    const killed = new Promise<never>((_, reject) => (die = reject));
    killed.catch(() => undefined);
    const holds: { suffix: string; reached: () => void; gate: Promise<void> }[] = [];
    const failing: string[] = [];
    const synced: string[] = [];
    const closedUnderSync: string[] = [];
    const syncing: number[] = [];
    const inFlight = new Set<Promise<void>>();
    const open = new Map<number, { readonly path: string; readonly inode: Inode | null; seen: number; readonly close: () => Promise<void> }>();

    const alive = async <T>(run: () => Promise<T>): Promise<T> => {
      if (dead) return killed;
      const running = run();
      const ended = running.then(() => undefined, () => undefined);
      inFlight.add(ended);
      const value = await running.finally(() => inFlight.delete(ended));
      return dead ? killed : value;
    };
    const opened = (fd: number, path: string, existed: boolean, close: () => Promise<void>): void => {
      const inode = fstatSync(fd).isDirectory() ? null : this.#inode(path, !existed);
      open.set(fd, { path, inode, seen: inode?.errors ?? 0, close });
    };
    const wrote = (fd: number, data: Uint8Array, at: number | null): void => {
      const inode = open.get(fd)!.inode!;
      const from = at ?? inode.live.length;
      const live = Buffer.alloc(Math.max(inode.live.length, from + data.length));
      inode.live.copy(live);
      live.set(data, from);
      inode.live = live;
      inode.dirty.push([from, from + data.length]);
    };
    const cutTo = (fd: number, length: number): void => {
      const inode = open.get(fd)!.inode!;
      inode.live = inode.live.subarray(0, length);
      for (const range of inode.dirty) range.splice(0, 2, Math.min(range[0], length), Math.min(range[1], length));
    };
    const sync = async (fd: number): Promise<void> => {
      syncing.push(fd);
      await syncNow(fd).finally(() => syncing.splice(syncing.indexOf(fd), 1));
    };
    const syncNow = async (fd: number): Promise<void> => {
      const file = open.get(fd)!;
      const { path, inode } = file;
      const names = inode === null ? this.#listed(path) : undefined;
      // Dirty until the fsync ends: one of another process meanwhile covers them too.
      const [live, dirty] = inode === null ? [Buffer.alloc(0), []] : [inode.live, [...inode.dirty]];
      for (const hold of holds.filter(({ suffix }) => path.endsWith(suffix))) {
        hold.reached();
        await Promise.race([hold.gate, killed]);
      }
      await new Promise((resolve) => setImmediate(resolve));
      // The process is gone; its writes are still in the page cache, for another one's fsync.
      if (dead) return killed;
      if (inode !== null) inode.dirty = inode.dirty.filter((range) => !dirty.includes(range));
      const at = failing.findIndex((suffix) => path.endsWith(suffix));
      if (at >= 0) {
        failing.splice(at, 1);
        if (inode !== null) file.seen = inode.errors += 1;
        throw sysError('EIO', 'fsync');
      }
      if (inode !== null && inode.errors > file.seen) {
        file.seen = inode.errors;
        throw sysError('EIO', 'fsync');
      }
      if (inode === null) this.#names.set(path, names!);
      else {
        // Another fsync may have ended meanwhile with more of the file; a truncation shrinks it.
        const disk = Buffer.alloc(Math.min(Math.max(live.length, inode.disk.length), inode.live.length));
        inode.disk.copy(disk);
        for (const [from, to] of dirty) live.copy(disk, from, from, to);
        inode.disk = disk;
      }
      synced.push(path);
    };
    const exists = (path: string): boolean => statSync(path, { throwIfNoEntry: false }) !== undefined;

    const raw: RawFs = {
      ...nodeRawFs,
      open: (path, flags, mode) =>
        alive(async () => {
          const existed = exists(path);
          const fd = await nodeRawFs.open(path, flags, mode);
          opened(fd, path, existed, () => nodeRawFs.close(fd));
          return fd;
        }),
      close: (fd) =>
        alive(() => {
          if (syncing.includes(fd)) closedUnderSync.push(open.get(fd)!.path);
          open.delete(fd);
          return nodeRawFs.close(fd);
        }),
      write: (fd, buffer, offset, length, position) =>
        alive(async () => {
          const n = await nodeRawFs.write(fd, buffer, offset, length, position);
          wrote(fd, buffer.subarray(offset, offset + n), position);
          return n;
        }),
      read: (...args) => alive(() => nodeRawFs.read(...args)),
      fsync: (fd) => alive(() => sync(fd)),
      ftruncate: (fd, length) => alive(() => nodeRawFs.ftruncate(fd, length).then(() => cutTo(fd, length))),
      link: (from, to) => alive(() => nodeRawFs.link(from, to)),
      rename: (from, to) => alive(() => nodeRawFs.rename(from, to)),
      unlink: (path) => alive(() => nodeRawFs.unlink(path)),
      stat: (path) => alive(() => nodeRawFs.stat(path)),
    };

    const io: FileSinkIo = {
      mkdir: (path, options) => alive(() => fsp.mkdir(path, options)),
      readdir: (path) => alive(() => fsp.readdir(path)),
      open: (path, flags, mode) =>
        alive(async () => {
          const existed = exists(path);
          const handle = await fsp.open(path, flags, mode);
          const { fd } = handle;
          opened(fd, path, existed, () => handle.close());
          const seam: Partial<Record<keyof FileHandle, unknown>> = {
            write: (data: string | Uint8Array, offset = 0, length?: number, position?: number) =>
              alive(async () => {
                const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data.subarray(offset, offset + (length ?? data.length - offset));
                const result = await handle.write(bytes, 0, bytes.length, position ?? null);
                wrote(fd, bytes.subarray(0, result.bytesWritten), flags === 'a' ? null : (position ?? null));
                return result;
              }),
            sync: () => alive(() => sync(fd)),
            truncate: (length: number) => alive(() => handle.truncate(length).then(() => cutTo(fd, length))),
            close: () => alive(() => (open.delete(fd), handle.close())),
          };
          return new Proxy(handle, {
            get: (target, name) => seam[name as keyof FileHandle] ?? ((value: unknown) => (typeof value === 'function' ? value.bind(target) : value))(Reflect.get(target, name, target)),
          });
        }),
    };

    return {
      raw,
      io,
      synced,
      closedUnderSync,
      hold(suffix) {
        let reached!: () => void;
        let release!: () => void;
        const waiting = new Promise<void>((resolve) => (reached = resolve));
        const hold = { suffix, reached, gate: new Promise<void>((resolve) => (release = resolve)) };
        holds.push(hold);
        return {
          reached: waiting,
          release: () => {
            if (holds.includes(hold)) holds.splice(holds.indexOf(hold), 1);
            release();
          },
        };
      },
      failSync: (suffix) => void failing.push(suffix),
      async kill() {
        dead = true;
        die(new Error('the process was killed'));
        await Promise.all(inFlight);
        for (const { close } of open.values()) void close().catch(() => undefined);
        open.clear();
      },
    };
  }
}
