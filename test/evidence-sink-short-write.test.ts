/**
 * The reference file sink and a short write (20-RV-8, R2-3; contracts §9.4 rule 1): a write the kernel cuts short is
 * finished or refused, never acknowledged.
 */
import { readFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sampleEvidenceRecords } from '../src/conformance/index.js';
import { POLICY_HASH, SETTING } from '../src/conformance/records.js';
import { CHECKPOINTS_FILE, createFileEvidenceSink, evidenceFileName, fileEvidenceSink } from '../src/evidence/file-sink.js';
import type { FileSinkIo } from '../src/evidence/file-sink.js';
import { readFileSinkRecords } from '../src/evidence/file-sink-reader.js';
import type { Checkpoint } from '../src/evidence/sink.js';
import { verifyEvidenceChain } from '../src/evidence/verify.js';
import type { Digest, EvidenceRecord } from '../src/state/store.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mcpack-sink-overlap-'));
  dirs.push(dir);
  return dir;
}

const signal = (): AbortSignal => new AbortController().signal;
const seqs = (items: readonly unknown[]): number[] => items.map((r) => (r as EvidenceRecord).evidenceSeq);

/** A FileHandle member, its methods bound to the handle. */
function bound(target: FileHandle, prop: string | symbol): unknown {
  const value = Reflect.get(target, prop) as unknown;
  return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
}

// ─── R2-3: a short write ────────────────────────────────────────────────────────

/**
 * The kernel writes only part of an append (ENOSPC after a partial write, a signal) and says so in `bytesWritten`:
 * `plan(call)` returns how many of the bytes asked for the handle takes that call (undefined: all of them).
 */
function shortWrites(plan: (call: number, asked: number) => number | undefined, only: (path: string) => boolean = () => true): { io: FileSinkIo; calls: () => number } {
  let call = 0;
  const io: FileSinkIo = {
    mkdir: (path, options) => fsp.mkdir(path, options),
    readdir: (path) => fsp.readdir(path),
    open: async (path, flags, mode) => {
      const handle = await fsp.open(path, flags, mode);
      if (!flags.startsWith('a') || !only(path)) return handle;
      return new Proxy(handle, {
        get(target, prop) {
          if (prop !== 'write') return bound(target, prop);
          return async (data: unknown, offset?: number, length?: number) => {
            call += 1;
            const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from((data as Buffer).subarray(offset ?? 0, (offset ?? 0) + (length ?? (data as Buffer).length)));
            const take = plan(call, bytes.length);
            const part = take === undefined ? bytes : bytes.subarray(0, Math.min(take, bytes.length));
            const { bytesWritten } = part.length === 0 ? { bytesWritten: 0 } : await target.write(part, 0, part.length);
            return { bytesWritten, buffer: data };
          };
        },
      });
    },
  };
  return { io, calls: () => call };
}

describe('R2-3: the file sink never acknowledges a short write', () => {
  it('a write the kernel cuts short is finished: every record held, each once', async () => {
    const dir = join(await tempDir(), 'sink');
    const { records, setting } = sampleEvidenceRecords(6);
    const seam = shortWrites((call, asked) => (call === 1 ? Math.floor(asked / 2) : call === 2 ? 7 : undefined));
    const sink = createFileEvidenceSink({ dir }, seam.io);
    expect(await sink.write(records, signal())).toEqual({ ackedThroughSeq: 6 });
    await sink.close();
    expect(seam.calls()).toBeGreaterThanOrEqual(3);
    const back = await readFileSinkRecords(dir);
    expect(seqs(back)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(verifyEvidenceChain(back, { setting }).ok).toBe(true);
    // Nothing torn is left behind.
    expect(readFileSync(join(dir, evidenceFileName(1)), 'utf8').endsWith('\n')).toBe(true);
  });

  it('a write that takes no bytes at all is refused, not acknowledged; the retry from a fresh open holds the records once', async () => {
    const dir = join(await tempDir(), 'sink');
    const { records, setting } = sampleEvidenceRecords(5);
    const seam = shortWrites((call, asked) => (call === 1 ? Math.floor(asked / 3) : 0));
    const sink = createFileEvidenceSink({ dir }, seam.io);
    await expect(sink.write(records, signal())).rejects.toThrow(/wrote no bytes/);
    // The partial bytes are a torn tail: the next write, from a healthy handle, cuts them.
    const retry = fileEvidenceSink({ dir });
    expect(await retry.write(records, signal())).toEqual({ ackedThroughSeq: 5 });
    await Promise.all([sink.close(), retry.close()]);
    const back = await readFileSinkRecords(dir);
    expect(seqs(back)).toEqual([1, 2, 3, 4, 5]);
    expect(verifyEvidenceChain(back, { setting }).ok).toBe(true);
  });

  it('the write that finishes a file before a rotation is looped too', async () => {
    const dir = join(await tempDir(), 'sink');
    const { records } = sampleEvidenceRecords(6);
    const line = Buffer.byteLength(`${JSON.stringify(records[0])}\n`, 'utf8');
    const seam = shortWrites((call, asked) => (call % 2 === 1 ? Math.max(1, Math.floor(asked / 2)) : undefined));
    const sink = createFileEvidenceSink({ dir, maxFileBytes: 3 * line }, seam.io);
    expect(await sink.write(records, signal())).toEqual({ ackedThroughSeq: 6 });
    await sink.close();
    expect(seqs(await readFileSinkRecords(dir))).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('a checkpoint line cut short is finished too', async () => {
    const dir = join(await tempDir(), 'sink');
    const seam = shortWrites((call, asked) => (call === 1 ? Math.floor(asked / 2) : undefined), (path) => path.endsWith(CHECKPOINTS_FILE));
    const sink = createFileEvidenceSink({ dir }, seam.io);
    const { records } = sampleEvidenceRecords(2);
    await sink.write(records, signal());
    const head: Digest = `sha384:${'01'.repeat(48)}`;
    const cp: Checkpoint = { v: 0, deployment: 'overlap-test', seq: 1, head, evidenceSeq: 1, evidenceHead: head, policyHash: POLICY_HASH, setting: SETTING, ts: 0, prev: null };
    expect(await sink.checkpoints!.append(cp, signal())).toEqual({ ok: true });
    await sink.close();
    expect(seam.calls()).toBeGreaterThanOrEqual(2);
    const lines = readFileSync(join(dir, CHECKPOINTS_FILE), 'utf8').split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ evidenceSeq: cp.evidenceSeq });
  });
});

