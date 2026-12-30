/**
 * An older copy learns that a newer MCPack wrote in the journal by reading only, before it takes a lock
 * (`lookForNewerFormat`, `src/journal/recover.ts`): it says "newer" only where recovery under the lock would, changes
 * nothing, and costs the same for a long journal. A caller's text in every field, torn in every way:
 * `test/torn-tail-text.test.ts`. A start and the offline commands ask it before any lock: `test/handover.test.ts`,
 * `test/cli-mcpack.test.ts`; beside real copies: `test/multi-copy/newer-format.multi.ts`.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createFileOps, type FileOps } from '../src/journal/fileops.js';
import { encodeBatch, FORMAT_VERSION, HEADER_BYTES, MAX_PAYLOAD_BYTES } from '../src/journal/format.js';
import { JournalNewerFormatError, lookForNewerFormat, newerFormatMessage, recover, TORN_TAIL_MAX_BYTES } from '../src/journal/recover.js';
import { cut, flipByte, formatOneJournal, smallJournal, withHeader, withNewerBatch, type BuiltBatch } from './support/journal-builder.js';

const ROOT = mkdtempSync(join(tmpdir(), 'mcpack-newer-look-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const ops: FileOps = createFileOps();
let made = 0;
function onDisk(bytes: Uint8Array): { readonly dir: string; readonly path: string } {
  const dir = join(ROOT, `j${(made += 1)}`);
  mkdirSync(join(dir, 'quarantine'), { recursive: true, mode: 0o700 });
  const path = join(dir, 'journal');
  writeFileSync(path, bytes, { mode: 0o600 });
  return { dir, path };
}

/** One batch of this version's format with a payload of `payload` bytes. Its records mean nothing: a look reads headers. */
function filler(payload: number): Uint8Array {
  const frames: Uint8Array[] = [];
  for (let left = payload; left > 0; ) {
    const frame = Math.min(left - 4, 16_000);
    // Never leave less than a frame of one byte.
    const size = left - 4 - frame > 0 && left - 4 - frame < 5 ? frame - 5 : frame;
    frames.push(Buffer.alloc(size, 'x'));
    left -= size + 4;
  }
  return encodeBatch({ writer: 1, firstSeq: 1, time: 1, frames });
}

describe('the look for a newer format, without a lock', () => {
  const small = smallJournal(3);
  const newer = withNewerBatch(smallJournal(3), FORMAT_VERSION + 1);
  const third = small.batches[2] as BuiltBatch;
  const damagedAt = third.offset + HEADER_BYTES + 9;

  it.each<[string, Uint8Array]>([
    ['after older batches', newer.bytes],
    ['the first batch: its own journal, or its compaction', withHeader(small.batches[0]!.bytes, { format: FORMAT_VERSION + 1 })],
    ['its header whole and its payload cut short', newer.bytes.subarray(0, newer.newer.offset + HEADER_BYTES + 5)],
    ['behind a damaged batch', flipByte(newer.bytes, damagedAt)],
    ['behind a torn batch', Buffer.concat([newer.bytes.subarray(0, third.offset + 30), newer.bytes.subarray(newer.newer.offset)])],
  ])("%s: the error of recovery under the lock, and nothing is changed", async (_what, bytes) => {
    const { dir, path } = onDisk(bytes);
    const before = { mtime: statSync(path).mtimeMs, entries: readdirSync(dir) };
    const seen = await lookForNewerFormat(path, ops);
    const recovery = await recover(path, ops).then(() => undefined, (error: unknown) => error);
    expect(recovery).toBeInstanceOf(JournalNewerFormatError);
    expect(seen).toEqual(recovery);
    expect(seen).toMatchObject({ format: (recovery as JournalNewerFormatError).format, offset: (recovery as JournalNewerFormatError).offset, message: newerFormatMessage(seen!.format) });
    expect({ mtime: statSync(path).mtimeMs, entries: readdirSync(dir) }).toEqual(before);
    expect(readFileSync(path)).toEqual(Buffer.from(bytes));
  });

  it.each<[string, Uint8Array]>([
    ['whole', small.bytes()],
    ['of format 1', formatOneJournal(small.batches)],
    ['empty', new Uint8Array(0)],
    ['shorter than a header', small.bytes().subarray(0, 20)],
    ['with a torn tail', cut(small.bytes(), 30)],
    ['damaged', flipByte(small.bytes(), damagedAt)],
    ['whose torn header names a newer format, without a valid checksum', flipByte(newer.bytes, newer.newer.offset + 41)],
    ['with a batch of format 0', withHeader(small.batches[0]!.bytes, { format: 0 })],
  ])('null for a journal %s that no newer version wrote in', async (_what, bytes) => {
    expect(await lookForNewerFormat(onDisk(bytes).path, ops)).toBeNull();
  });

  it("null, never an error, when the journal isn't there or can't be read: the read under the lock says why", async () => {
    expect(await lookForNewerFormat(join(ROOT, 'none'), ops)).toBeNull();
    const { path } = onDisk(newer.bytes);
    const broken = { ...ops, readAt: async () => Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' })) };
    expect(await lookForNewerFormat(path, broken)).toBeNull();
  });

  it('a journal that is a FIFO is never opened: that would wait for a writer; the start refuses it as it did', async () => {
    const path = join(ROOT, 'fifo');
    execFileSync('mkfifo', ['-m', '600', path]);
    let opened = 0;
    // Never the real open: one that waits would keep this process from ending.
    const open = async (): Promise<number> => ((opened += 1), Promise.reject(new Error('opened')));
    expect(await lookForNewerFormat(path, { ...ops, open })).toBeNull();
    expect(opened).toBe(0);
  });

  it('a newer batch is found wherever the last 4 MiB and 44 bytes start and wherever a read of them ends, in the same few reads for 5 MB and for 50', async () => {
    const chunk = 1024 * 1024;
    const last = withHeader(filler(MAX_PAYLOAD_BYTES), { format: FORMAT_VERSION + 1 });
    expect(last.length).toBe(TORN_TAIL_MAX_BYTES);
    const short = withHeader(filler(200), { format: FORMAT_VERSION + 1 });
    const old = filler(3_000);
    const reads = async (parts: readonly Uint8Array[]): Promise<{ readonly at: number | undefined; readonly reads: number }> => {
      let n = 0;
      const counting: FileOps = { ...ops, readAt: async (fd, into, at) => ((n += 1), ops.readAt(fd, into, at)) };
      const seen = await lookForNewerFormat(onDisk(Buffer.concat(parts)).path, counting);
      return { at: seen?.offset, reads: n };
    };
    const lots = (bytes: number): Uint8Array[] => Array.from({ length: Math.ceil(bytes / old.length) }, () => old);
    const five = lots(5_000_000);
    const at = five.length * old.length;
    // The longest batch there can be, alone in the bytes that are read.
    expect(await reads([...five, last])).toMatchObject({ at });
    // The header across the end of the first read, at each of its bytes, and just before and after.
    for (let into = -1; into <= HEADER_BYTES; into += 1) {
      const after = TORN_TAIL_MAX_BYTES - chunk + into - short.length;
      expect((await reads([...five, short, filler(after - HEADER_BYTES)])).at).toBe(at);
    }
    // A newer version's compaction rewrote the file, and its last batch is longer than any of this version's.
    expect(await reads([short, Buffer.alloc(5_000_000, 'x')])).toEqual({ at: 0, reads: 1 });
    const whole = await reads(five);
    expect(whole).toEqual({ at: undefined, reads: 6 });
    expect(await reads(lots(50_000_000))).toEqual(whole);
  }, 60_000);

  it('a file replaced under the look says nothing about the journal that is there now', async () => {
    const older = small.bytes();
    /** After the first read of each look, the next of `files` is put in place. */
    const replacing = (path: string, files: Uint8Array[]): FileOps => ({
      ...ops,
      readAt: async (fd, into, at) => {
        const n = await ops.readAt(fd, into, at);
        const next = at === 0 ? files.shift() : undefined;
        if (next !== undefined) {
          writeFileSync(`${path}.new`, next);
          renameSync(`${path}.new`, path);
        }
        return n;
      },
    });
    // A backup restored over a newer version's journal; a compaction by the newer version; one at every look.
    const restored = onDisk(newer.bytes).path;
    expect(await lookForNewerFormat(restored, replacing(restored, [older]))).toBeNull();
    const compacted = onDisk(newer.bytes).path;
    const snapshot = withHeader(small.batches[0]!.bytes, { format: FORMAT_VERSION + 1 });
    expect(await lookForNewerFormat(compacted, replacing(compacted, [snapshot]))).toMatchObject({ offset: 0 });
    const always = onDisk(newer.bytes).path;
    expect(await lookForNewerFormat(always, replacing(always, Array.from({ length: 9 }, () => newer.bytes)))).toBeNull();
  });

  it('a file cut under the look: what it no longer holds is never read from what an earlier read left behind', async () => {
    const { path } = onDisk(Buffer.alloc(2 * 1024 * 1024, 'x'));
    let n = 0;
    const cutting: FileOps = {
      ...ops,
      readAt: async (fd, into, at) => {
        // The third read is the buffer's second: a newer header an earlier read left in it, and the file cut to less.
        if ((n += 1) === 3) {
          truncateSync(path, 1_000);
          into.set(withHeader(filler(200), { format: FORMAT_VERSION + 1 }), 100);
        }
        return ops.readAt(fd, into, at);
      },
    };
    expect(await lookForNewerFormat(path, cutting)).toBeNull();
    expect(n).toBeGreaterThan(3);
  });
});
