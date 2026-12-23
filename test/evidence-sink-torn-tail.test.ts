/**
 * The reference file sink's open after a crash (20-RV-8, the second reviewer #7): a torn tail the length of the tail window, cut
 * off a short valid line, leaves a valid file.
 */
import { mkdirSync, writeFileSync as writeFileRaw } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sampleEvidenceRecords } from '../src/conformance/index.js';
import { evidenceFileName, fileEvidenceSink } from '../src/evidence/file-sink.js';
import { readFileSinkRecords } from '../src/evidence/file-sink-reader.js';
import type { EvidenceRecord } from '../src/state/store.js';

/** 21A-12b: the sink refuses a file with group or other access, so a test's files are private, as the sink's own are. */
const writeFileSync = (path: Parameters<typeof writeFileRaw>[0], data: Parameters<typeof writeFileRaw>[1]): void => writeFileRaw(path, data, { mode: 0o600 });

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

// ─── the second reviewer #7: a long torn tail cut off a short valid line ─────────────────────

describe('prepare after cutting a torn tail the length of the tail window', () => {
  it('a short valid line followed by 65,535 torn bytes: the tail is cut and the sink writes', async () => {
    const dir = join(await tempDir(), 'sink');
    mkdirSync(dir, { mode: 0o700 });
    const { records } = sampleEvidenceRecords(2);
    writeFileSync(join(dir, evidenceFileName(1)), `${JSON.stringify(records[0])}\n${'x'.repeat(65_535)}`);
    const sink = fileEvidenceSink({ dir });
    expect(await sink.write(records, signal())).toEqual({ ackedThroughSeq: 2 });
    await sink.close();
    expect(seqs(await readFileSinkRecords(dir))).toEqual([1, 2]);
  });

  it('every torn length around the window: the same, and a valid line over the window is still refused', async () => {
    const { records } = sampleEvidenceRecords(2);
    const first = `${JSON.stringify(records[0])}\n`;
    for (const torn of [65_534, 65_535, 65_536, 65_537]) {
      const dir = join(await tempDir(), 'sink');
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(join(dir, evidenceFileName(1)), `${first}${'x'.repeat(torn)}`);
      const sink = fileEvidenceSink({ dir });
      // A torn tail past the window has no line end inside it: that is the sink's refusal, as before.
      if (torn >= 65_536) {
        await expect(sink.write(records, signal())).rejects.toThrow(/no line end in its last 65536 bytes/);
      } else {
        expect(await sink.write(records, signal())).toEqual({ ackedThroughSeq: 2 });
      }
      await sink.close();
    }
    const dir = join(await tempDir(), 'sink');
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, evidenceFileName(1)), `${'y'.repeat(70_000)}\n`);
    await expect(fileEvidenceSink({ dir }).write(records, signal())).rejects.toThrow('has a line over 65536 bytes');
  });
});
