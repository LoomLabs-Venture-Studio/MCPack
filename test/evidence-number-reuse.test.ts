/**
 * Evidence numbers used again (Phase 22; docs/contracts.md §9.4 rule 3): after an accepted truncation, a restored
 * backup or a new journal, the journal's new records take numbers the file sink holds under other records. The file
 * sink acknowledged those without storing them. Here two chained histories share records 1 to 10 and part after that.
 * The served side (the drain's line, the documented procedure) is in `evidence-sink.test.ts`.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFileEvidenceSink, EvidenceNumberError, evidenceFileName, fileEvidenceSink } from '../src/evidence/file-sink.js';
import type { FileSinkIo } from '../src/evidence/file-sink.js';
import { readFileSinkRecords } from '../src/evidence/file-sink-reader.js';
import { verifyEvidenceChain } from '../src/evidence/verify.js';
import { JournalChain, prepareRecord } from '../src/journal/chain.js';
import type { UnchainedRecord } from '../src/journal/chain.js';
import type { EvidenceRecord } from '../src/state/store.js';
import { callRecord, firstCheckpoint, gateRecord, SETTING, T0 } from './support/journal-builder.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function sinkDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'mcpack-evidence-numbers-'));
  dirs.push(root);
  return join(root, 'sink');
}

/** Chain `records` after `chain`, one batch each, as the journal's writer does. */
function chained(chain: JournalChain, records: readonly UnchainedRecord[]): { readonly chain: JournalChain; readonly records: EvidenceRecord[] } {
  const out: EvidenceRecord[] = [];
  let at = chain;
  for (const record of records) {
    const sealed = at.seal([prepareRecord(record, SETTING.alg)], { time: T0, writer: 1 });
    at = sealed.next;
    for (const r of sealed.records) if (r.kind === 'evidence') out.push(r.record as unknown as EvidenceRecord);
  }
  return { chain: at, records: out };
}

const calls = (from: number, count: number, name: string, pad: (n: number) => number = () => 0): UnchainedRecord[] =>
  Array.from({ length: count }, (_, i) => callRecord(SETTING, `dec_${name}_${from + i}`, { extra: { args: { note: 'x'.repeat(pad(from + i)) } } }));

/** Records 1 to 10, kept by the truncation; 11 to 30 as the sink got them; 11 to 40 as the journal goes on after it. */
const KEPT = 10;
const HELD = 30;
const shared = chained(JournalChain.empty(), [firstCheckpoint(), ...calls(2, KEPT - 1, 'shared')]);
const lost = [...shared.records, ...chained(shared.chain, calls(11, HELD - KEPT, 'lost')).records];
const gap = gateRecord('gap', { cause: 'accepted_truncation', lastGoodSeq: KEPT, discardedBytes: 9, quarantineFile: 'quarantine/accepted-10-1.bin' });
const after = [...shared.records, ...chained(shared.chain, [gap, ...calls(12, 29, 'after')]).records];

const span = (records: readonly EvidenceRecord[], from: number, to: number): EvidenceRecord[] => records.slice(from - 1, to);
const signal = (): AbortSignal => new AbortController().signal;
const evidenceFiles = (dir: string): string[] => readdirSync(dir).filter((name) => name.startsWith('evidence-')).sort();
const contents = (dir: string): string => evidenceFiles(dir).map((name) => `${name}\n${readFileSync(join(dir, name), 'utf8')}`).join('');
const seqs = async (dir: string): Promise<number[]> => (await readFileSinkRecords(dir)).map((r) => (r as EvidenceRecord).evidenceSeq);
const upTo = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);

/** About six of these records a file, so the held ones fill several. */
const SMALL_FILES = 4_096;

describe('a record with a number the sink holds, but another record', () => {
  it('the histories are what a journal writes: each verifies, and they part at the gap record', () => {
    for (const records of [lost, after]) expect(verifyEvidenceChain(records, { setting: SETTING })).toMatchObject({ ok: true, records: records.length });
    expect(after[KEPT]).toMatchObject({ evidenceSeq: KEPT + 1, phase: 'gap', cause: 'accepted_truncation' });
    expect(after[KEPT - 1]).toEqual(lost[KEPT - 1]);
  });

  it.each([
    ['the gap record alone', 11, 11],
    ['a batch below what is held', 11, 20],
    ['one that starts with true replays', 5, 20],
    ['one that ends at what is held', 11, 30],
    ['one that goes past it', 11, 40],
  ])('%s is refused: nothing stored, nothing acknowledged, as often as it is sent', async (_name, from, to) => {
    for (const maxFileBytes of [undefined, SMALL_FILES]) {
      const dir = await sinkDir();
      const open = () => fileEvidenceSink({ dir, ...(maxFileBytes === undefined ? {} : { maxFileBytes }) });
      const sink = open();
      await sink.write(lost, signal());
      if (maxFileBytes !== undefined) expect(evidenceFiles(dir).length).toBeGreaterThan(3);
      const before = contents(dir);
      const highest = Math.min(to, HELD);
      const again = open();
      for (const instance of [sink, again, sink]) {
        const refusal = await instance.write(span(after, from, to), signal()).then(() => undefined, (error: unknown) => error as Error);
        expect(refusal).toBeInstanceOf(EvidenceNumberError);
        expect(refusal!.message).toBe(
          `MCPack: the evidence file sink in ${dir} holds another record with evidenceSeq ${highest} than the journal sends, so it stored and ` +
            "acknowledged nothing of this batch: the journal's evidence went back (an accepted truncation, a restored backup or a new journal), and " +
            "its new records reuse numbers the sink's files hold. The evidence stays in the journal, and calls go on until the buffer is full. " +
            'Stop every copy, move that directory aside and keep it, then start again: see docs/evidence.md, "Accepting the loss".',
        );
      }
      expect(contents(dir)).toBe(before);
      // The history it holds still goes on.
      expect(await sink.write(span(lost, 1, 5), signal())).toEqual({ ackedThroughSeq: HELD });
      await Promise.all([sink.close(), again.close()]);
    }
  });

  it('what the journal kept is still a replay, and a sink that holds no more than that takes the new history', async () => {
    const dir = await sinkDir();
    const sink = fileEvidenceSink({ dir });
    await sink.write(span(lost, 1, KEPT), signal());
    expect(await sink.write(after, signal())).toEqual({ ackedThroughSeq: 40 });
    await sink.close();
    expect(verifyEvidenceChain(await readFileSinkRecords(dir), { setting: SETTING })).toMatchObject({ ok: true, records: 40 });
  });

  it('with the old files moved aside, the new history is stored from where the journal sends it, the gap record included', async () => {
    const dir = await sinkDir();
    const sink = fileEvidenceSink({ dir });
    await sink.write(lost, signal());
    await expect(sink.write(span(after, 9, 40), signal())).rejects.toThrow(EvidenceNumberError);
    renameSync(dir, `${dir}.before`);
    mkdirSync(dir, { mode: 0o700 });
    expect(await sink.write(span(after, 9, 40), signal())).toEqual({ ackedThroughSeq: 40 });
    await sink.close();
    const [old, now] = [(await readFileSinkRecords(`${dir}.before`)) as EvidenceRecord[], (await readFileSinkRecords(dir)) as EvidenceRecord[]];
    expect(now).toEqual(span(after, 9, 40));
    // The old files up to there and the new ones are one chain.
    expect(verifyEvidenceChain([...span(old, 1, 8), ...now], { setting: SETTING })).toMatchObject({ ok: true, records: 40 });
  });
});

describe('a true replay is still skipped', () => {
  it.each([['one file', undefined], ['several files', SMALL_FILES]])('%s: one record, part of a batch, the whole batch and one that goes on, by a new instance too', async (_name, maxFileBytes) => {
    const dir = await sinkDir();
    const open = () => fileEvidenceSink({ dir, ...(maxFileBytes === undefined ? {} : { maxFileBytes }) });
    const first = open();
    await first.write(span(lost, 1, 20), signal());
    const before = contents(dir);
    // The copy crashed before it recorded the acknowledgement: a new instance gets the records again.
    const second = open();
    for (const instance of [second, first]) {
      for (const [from, to] of [[20, 20], [1, 1], [7, 13], [1, 20]] as const) {
        expect(await instance.write(span(lost, from, to), signal())).toEqual({ ackedThroughSeq: 20 });
      }
    }
    expect(contents(dir)).toBe(before);
    expect(await Promise.all([first.write(span(lost, 12, 30), signal()), second.write(span(lost, 15, 30), signal())])).toEqual([{ ackedThroughSeq: 30 }, { ackedThroughSeq: 30 }]);
    await Promise.all([first.close(), second.close()]);
    expect(await seqs(dir)).toEqual(upTo(HELD));
    expect(verifyEvidenceChain(await readFileSinkRecords(dir), { setting: SETTING }).ok).toBe(true);
  });

  it('the first line of a new file torn by the crash: the record before it is found in the file before', async () => {
    const dir = await sinkDir();
    const first = fileEvidenceSink({ dir });
    await first.write(span(lost, 1, 20), signal());
    await first.close();
    writeFileSync(join(dir, evidenceFileName(21)), JSON.stringify(lost[20]).slice(0, 40), { mode: 0o600 });
    const sink = fileEvidenceSink({ dir });
    await expect(sink.write(span(after, 15, 25), signal())).rejects.toThrow('another record with evidenceSeq 20');
    expect(await sink.write(span(lost, 15, 25), signal())).toEqual({ ackedThroughSeq: 25 });
    await sink.close();
    expect(await seqs(dir)).toEqual(upTo(25));
  });

  it('every record of a file of many reads is found, and told from another, whatever the lines\' lengths', async () => {
    // From 0 to 16,000 bytes of padding: from hundreds of lines a read down to four.
    const { records } = chained(JournalChain.empty(), [firstCheckpoint(), ...calls(2, 400, 'long', (n) => (n % 3 === 0 ? (n * 7_919) % 16_001 : n % 50))]);
    const last = records[400]!;
    const dir = await sinkDir();
    const sink = fileEvidenceSink({ dir });
    await sink.write(records, signal());
    expect(evidenceFiles(dir)).toHaveLength(1);
    expect(Buffer.byteLength(contents(dir))).toBeGreaterThan(10 * 65_536);
    // The one held last needs no read.
    for (const record of records.slice(0, 400)) {
      expect(await sink.write([record], signal())).toEqual({ ackedThroughSeq: 401 });
      await expect(sink.write([{ ...record, hash: last.hash }], signal())).rejects.toThrow(`another record with evidenceSeq ${record.evidenceSeq} `);
    }
    await sink.close();
  }, 60_000);

  it('costs a normal write, and a replay that ends at what is held, no read of a file', async () => {
    const dir = await sinkDir();
    const opened: string[] = [];
    const io: FileSinkIo = {
      mkdir: (path, options) => fsp.mkdir(path, options),
      readdir: (path) => fsp.readdir(path),
      open: (path, flags, mode) => {
        opened.push(`${flags} ${path.slice(dir.length + 1)}`);
        return fsp.open(path, flags, mode);
      },
    };
    const sink = createFileEvidenceSink({ dir }, io);
    await sink.write(span(lost, 1, 10), signal());
    opened.length = 0;
    await sink.write(span(lost, 11, 20), signal());
    await sink.write(span(lost, 11, 20), signal());
    await sink.write(span(lost, 15, 25), signal());
    expect(opened).toEqual([]);
    await sink.write(span(lost, 11, 20), signal());
    expect(opened).toEqual([`r ${evidenceFileName(1)}`]);
    await sink.close();
    // A new instance reads the newest file's end, as it always did, and nothing more.
    opened.length = 0;
    const again = createFileEvidenceSink({ dir }, io);
    await again.write(span(lost, 11, 25), signal());
    expect(opened).toEqual([`r+ ${evidenceFileName(1)}`, `a ${evidenceFileName(1)}`]);
    await again.close();
  });
});

describe('old files the operator moved away (docs/evidence.md, retention)', () => {
  /** The held history in small files, all but `keep` moved to an archive. */
  async function archived(keep: (names: readonly string[]) => readonly string[]) {
    const dir = await sinkDir();
    const archive = `${dir}.archive`;
    mkdirSync(archive, { mode: 0o700 });
    const sink = fileEvidenceSink({ dir, maxFileBytes: SMALL_FILES });
    await sink.write(span(lost, 1, 25), signal());
    const names = evidenceFiles(dir);
    expect(names.length).toBeGreaterThan(3);
    const kept = keep(names);
    const moved = names.filter((name) => !kept.includes(name));
    for (const name of moved) renameSync(join(dir, name), join(archive, name));
    const back = (): void => moved.forEach((name) => renameSync(join(archive, name), join(dir, name)));
    return { dir, sink, names, moved, back, first: (name: string) => Number(name.slice(9, 25)) };
  }

  it('the sink goes on, by the open instance and a new one, and a replay in the newest file needs none of them', async () => {
    const { dir, sink, names, first } = await archived((all) => all.slice(-1));
    const newest = first(names[names.length - 1]!);
    const again = fileEvidenceSink({ dir, maxFileBytes: SMALL_FILES });
    for (const instance of [sink, again]) {
      expect(await instance.write(span(lost, newest, newest), signal())).toEqual({ ackedThroughSeq: 25 });
      expect(await instance.write(span(lost, 2, 25), signal())).toEqual({ ackedThroughSeq: 25 });
    }
    expect(await again.write(span(lost, 20, 30), signal())).toEqual({ ackedThroughSeq: 30 });
    await Promise.all([sink.close(), again.close()]);
  });

  it('a replay that ends in a file moved away is refused, the new history or the old one, until the file is back', async () => {
    // The oldest files gone, and one from the middle gone.
    for (const keep of [(all: readonly string[]) => all.slice(-1), (all: readonly string[]) => all.filter((_, i) => i !== 1)]) {
      const { dir, sink, moved, back, first } = await archived(keep);
      const missing = first(moved[moved.length - 1]!) + 1;
      const before = contents(dir);
      for (const history of [lost, after]) {
        const refusal = await sink.write(span(history, 1, missing), signal()).then(() => undefined, (error: unknown) => error as Error);
        expect(refusal).toBeInstanceOf(EvidenceNumberError);
        expect(refusal!.message).toBe(
          `MCPack: the evidence file sink in ${dir} can't tell whether it held the journal's record with evidenceSeq ${missing}: its files go past ` +
            'that number, but none has the record, so it stored and acknowledged nothing of this batch. If old evidence files were moved away, put the ' +
            "one with that record back until the sink has caught up. If the journal's evidence went back (an accepted truncation, a restored backup or a " +
            'new journal), see docs/evidence.md, "Accepting the loss".',
        );
      }
      expect(contents(dir)).toBe(before);
      back();
      expect(await sink.write(span(lost, 1, missing), signal())).toEqual({ ackedThroughSeq: 25 });
      if (missing > KEPT) await expect(sink.write(span(after, 1, missing), signal())).rejects.toThrow('holds another record');
      await sink.close();
    }
  });

  it('a damaged line where the record should be is an error, never a match', async () => {
    const dir = await sinkDir();
    const sink = fileEvidenceSink({ dir });
    await sink.write(lost, signal());
    const path = join(dir, evidenceFileName(1));
    const lines = readFileSync(path, 'utf8').split('\n');
    writeFileSync(path, lines.map((line, i) => (i === 11 ? 'x'.repeat(line.length) : line)).join('\n'));
    await expect(sink.write(span(lost, 8, 12), signal())).rejects.toThrow(`a line of the evidence file ${evidenceFileName(1)} isn't JSON`);
    // The number is there, and the hash isn't.
    writeFileSync(path, lines.map((line, i) => (i === 11 ? line.replace(/"hash":"[^"]*"/, '"hash":null') : line)).join('\n'));
    await expect(sink.write(span(lost, 8, 12), signal())).rejects.toThrow("can't tell whether it held");
    // Its line was taken out: the one in its place has another number.
    writeFileSync(path, lines.filter((_, i) => i !== 11).join('\n'));
    await expect(sink.write(span(lost, 8, 12), signal())).rejects.toThrow("can't tell whether it held");
    await sink.close();
  });

  it('an old file that lost its record in another way is one that lacks it: refused, never skipped', async () => {
    const dir = await sinkDir();
    const sink = fileEvidenceSink({ dir, maxFileBytes: SMALL_FILES });
    await sink.write(lost, signal());
    const path = join(dir, evidenceFileName(1));
    const whole = readFileSync(path, 'utf8');
    const lines = whole.split('\n');
    // Cut to part of its first line; without its first lines; lines that are no records; whole again.
    for (const [text, refused] of [[whole.slice(0, 100), true], [lines.slice(3).join('\n'), true], ['{}\n{}\n{}\n', true], ['', true], [whole, false]] as const) {
      writeFileSync(path, text);
      const answer = sink.write(span(lost, 1, 2), signal());
      if (refused) await expect(answer).rejects.toThrow("can't tell whether it held the journal's record with evidenceSeq 2:");
      else expect(await answer).toEqual({ ackedThroughSeq: HELD });
    }
    await sink.close();
  });
});
