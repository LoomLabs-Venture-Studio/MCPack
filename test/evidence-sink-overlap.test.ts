/**
 * The reference file sink under overlap (20-RV-8, R2-1; contracts §9.4 rule 3): two instances over one directory,
 * writing at the same moment, hold each record once.
 */
import { mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sampleEvidenceRecords } from '../src/conformance/index.js';
import { CHECKPOINTS_FILE, createFileEvidenceSink, fileEvidenceSink } from '../src/evidence/file-sink.js';
import type { FileSinkIo } from '../src/evidence/file-sink.js';
import { readFileSinkRecords } from '../src/evidence/file-sink-reader.js';
import { checkpointDigest } from '../src/evidence/checkpoint.js';
import type { Checkpoint } from '../src/evidence/sink.js';
import { POLICY_HASH, SETTING } from '../src/conformance/records.js';
import { verifyEvidenceChain } from '../src/evidence/verify.js';
import type { EvidenceRecord } from '../src/state/store.js';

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
const span = (records: readonly EvidenceRecord[], from: number, to: number): EvidenceRecord[] => records.slice(from - 1, to);
const seqs = (items: readonly unknown[]): number[] => items.map((r) => (r as EvidenceRecord).evidenceSeq);

/** A FileHandle member, its methods bound to the handle. */
function bound(target: FileHandle, prop: string | symbol): unknown {
  const value = Reflect.get(target, prop) as unknown;
  return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
}

describe('R2-1: instances over one directory, writing at the same moment (§9.4 rule 3)', () => {
  it('two instances given the same batch at once: each record once, and the chain verifies', async () => {
    const dir = join(await tempDir(), 'sink');
    const { records, setting } = sampleEvidenceRecords(6);
    const a = fileEvidenceSink({ dir });
    const b = fileEvidenceSink({ dir });
    const answers = await Promise.all([a.write(records, signal()), b.write(records, signal())]);
    await Promise.all([a.close(), b.close()]);
    expect(answers).toEqual([{ ackedThroughSeq: 6 }, { ackedThroughSeq: 6 }]);
    const back = await readFileSinkRecords(dir);
    expect(seqs(back)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(verifyEvidenceChain(back, { setting }).ok).toBe(true);
  });

  it('three instances, overlapping ranges at once, with rotations: each record once, in order', async () => {
    const dir = join(await tempDir(), 'sink');
    const { records, setting } = sampleEvidenceRecords(24);
    const line = Buffer.byteLength(`${JSON.stringify(records[0])}\n`, 'utf8');
    const open = (): ReturnType<typeof fileEvidenceSink> => fileEvidenceSink({ dir, maxFileBytes: 5 * line });
    const [x, y, z] = [open(), open(), open()];
    await x.write(span(records, 1, 4), signal());
    const rounds: [number, number][][] = [
      [[3, 12], [5, 12], [1, 12]],
      [[9, 20], [13, 24], [9, 24]],
    ];
    for (const round of rounds) {
      await Promise.all(round.map(([from, to], i) => [x, y, z][i]!.write(span(records, from, to), signal())));
    }
    await Promise.all([x.close(), y.close(), z.close()]);
    const back = await readFileSinkRecords(dir);
    expect(seqs(back)).toEqual(Array.from({ length: 24 }, (_, i) => i + 1));
    expect(verifyEvidenceChain(back, { setting }).ok).toBe(true);
  });

  it('the directory is judged by its real path: an instance reaching it through a symlink takes the same turn', async () => {
    const root = await tempDir();
    const dir = join(root, 'sink');
    mkdirSync(dir, { mode: 0o700 });
    const link = join(root, 'link');
    symlinkSync(dir, link);
    const { records } = sampleEvidenceRecords(8);
    const a = fileEvidenceSink({ dir });
    const b = fileEvidenceSink({ dir: link });
    await Promise.all([a.write(records, signal()), b.write(records, signal())]);
    await Promise.all([a.close(), b.close()]);
    expect(seqs(await readFileSinkRecords(dir))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('a write that fails gives its turn up: the instance behind it writes', async () => {
    const dir = join(await tempDir(), 'sink');
    const { records } = sampleEvidenceRecords(4);
    let fail = true;
    const io: FileSinkIo = {
      mkdir: (path, options) => fsp.mkdir(path, options),
      readdir: (path) => fsp.readdir(path),
      open: async (path, flags, mode) => {
        if (fail && flags.startsWith('a')) {
          fail = false;
          throw new Error('EIO: planted');
        }
        return fsp.open(path, flags, mode);
      },
    };
    const a = createFileEvidenceSink({ dir }, io);
    const b = fileEvidenceSink({ dir });
    const [first, second] = await Promise.allSettled([a.write(records, signal()), b.write(records, signal())]);
    expect(first.status).toBe('rejected');
    expect(second).toEqual({ status: 'fulfilled', value: { ackedThroughSeq: 4 } });
    await Promise.all([a.close(), b.close()]);
    expect(seqs(await readFileSinkRecords(dir))).toEqual([1, 2, 3, 4]);
  });

  it('a write waiting its turn stops waiting when its signal aborts, and gives the turn on without holding anything up', async () => {
    const dir = join(await tempDir(), 'sink');
    const { records } = sampleEvidenceRecords(4);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let hung = false;
    // The first instance's append hangs until released: a local write that does not return.
    const slow: FileSinkIo = {
      mkdir: (path, options) => fsp.mkdir(path, options),
      readdir: (path) => fsp.readdir(path),
      open: async (path, flags, mode) => {
        const handle = await fsp.open(path, flags, mode);
        if (!flags.startsWith('a')) return handle;
        return new Proxy(handle, {
          get(target, prop) {
            if (prop !== 'write') return bound(target, prop);
            return async (...args: unknown[]) => {
              if (!hung) {
                hung = true;
                await held;
              }
              return (target.write as (...a: unknown[]) => Promise<unknown>)(...args);
            };
          },
        });
      },
    };
    const a = createFileEvidenceSink({ dir }, slow);
    const b = fileEvidenceSink({ dir });
    const c = fileEvidenceSink({ dir });
    const writing = a.write(records, signal());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(hung).toBe(true);
    const controller = new AbortController();
    const waiting = b.write(records, controller.signal);
    const behind = c.write(records, signal());
    setTimeout(() => controller.abort(new Error('stopped waiting')), 20);
    await expect(waiting).rejects.toThrow('stopped waiting');
    release();
    expect(await writing).toEqual({ ackedThroughSeq: 4 });
    // The one behind the aborted waiter was not stuck behind it; it found everything held.
    expect(await behind).toEqual({ ackedThroughSeq: 4 });
    await Promise.all([a.close(), b.close(), c.close()]);
    expect(seqs(await readFileSinkRecords(dir))).toEqual([1, 2, 3, 4]);
  });

  it('an already-aborted signal refuses before it waits or reads anything', async () => {
    const dir = join(await tempDir(), 'sink');
    const sink = fileEvidenceSink({ dir });
    const aborted = new AbortController();
    aborted.abort(new Error('already'));
    await expect(sink.write(sample(1), aborted.signal)).rejects.toThrow('already');
    await sink.close();
  });
});

function sample(count: number): readonly EvidenceRecord[] {
  return sampleEvidenceRecords(count).records;
}


describe('20-RV-8: checkpoint appends of instances over one directory take turns too', () => {
  const cp = (seq: number, prev: Checkpoint | null): Checkpoint => {
    const head = `sha384:${String(seq).padStart(2, '0').repeat(48)}` as Checkpoint['head'];
    return { v: 0, deployment: 'overlap-test', seq, head, evidenceSeq: seq, evidenceHead: head, policyHash: POLICY_HASH, setting: SETTING, ts: 0, prev: prev === null ? null : checkpointDigest(prev) };
  };

  it('two instances appending the same checkpoint at once: one line; the other is acknowledged again, as for a duplicate', async () => {
    const dir = join(await tempDir(), 'sink');
    const a = fileEvidenceSink({ dir });
    const b = fileEvidenceSink({ dir });
    const first = cp(1, null);
    const second = cp(2, first);
    expect(await Promise.all([a.checkpoints!.append(first, signal()), b.checkpoints!.append(first, signal())])).toEqual([{ ok: true }, { ok: true }]);
    expect(await Promise.all([a.checkpoints!.append(second, signal()), b.checkpoints!.append(second, signal())])).toEqual([{ ok: true }, { ok: true }]);
    await Promise.all([a.close(), b.close()]);
    const lines = readFileSync(join(dir, CHECKPOINTS_FILE), 'utf8').split('\n').filter((l) => l !== '');
    expect(lines.map((l) => (JSON.parse(l) as Checkpoint).seq)).toEqual([1, 2]);
  });

  it('a checkpoint append does not wait behind an evidence write of another instance', async () => {
    const dir = join(await tempDir(), 'sink');
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const slow: FileSinkIo = {
      mkdir: (path, options) => fsp.mkdir(path, options),
      readdir: (path) => fsp.readdir(path),
      open: async (path, flags, mode) => {
        const handle = await fsp.open(path, flags, mode);
        if (!flags.startsWith('a') || !path.includes('evidence-')) return handle;
        return new Proxy(handle, {
          get(target, prop) {
            if (prop !== 'write') return bound(target, prop);
            return async (...args: unknown[]) => {
              await held;
              return (target.write as (...a: unknown[]) => Promise<unknown>)(...args);
            };
          },
        });
      },
    };
    const a = createFileEvidenceSink({ dir }, slow);
    const b = fileEvidenceSink({ dir });
    const writing = a.write(sampleEvidenceRecords(2).records, signal());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await b.checkpoints!.append(cp(1, null), signal())).toEqual({ ok: true });
    release();
    await writing;
    await Promise.all([a.close(), b.close()]);
  });
});
