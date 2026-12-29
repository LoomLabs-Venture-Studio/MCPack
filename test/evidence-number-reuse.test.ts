/**
 * Evidence numbers used again (Phase 22; docs/contracts.md §9.4 rule 3): after an accepted truncation, a restored
 * backup or a new journal, the journal's new records take numbers the file sink holds under other records. The file
 * sink acknowledged those without storing them. Here two chained histories share records 1 to 10 and part after that.
 * A sink acknowledges a number only when it holds that record, so files with a gap, or changed by hand, are here too.
 * The served side (the drain's line, the documented procedure) is in `evidence-sink.test.ts`.
 */
import { copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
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
      const again = open();
      for (const instance of [sink, again, sink]) {
        const refusal = await instance.write(span(after, from, to), signal()).then(() => undefined, (error: unknown) => error as Error);
        expect(refusal).toBeInstanceOf(EvidenceNumberError);
        expect(refusal!.message).toBe(
          `MCPack: the evidence file sink in ${dir} holds another record with evidenceSeq 11 than the journal has, so it stored and ` +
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
    await expect(sink.write(span(after, 15, 25), signal())).rejects.toThrow('another record with evidenceSeq 15 ');
    expect(await sink.write(span(lost, 15, 25), signal())).toEqual({ ackedThroughSeq: 25 });
    await sink.close();
    expect(await seqs(dir)).toEqual(upTo(25));
  });

  it('every record of a file of many reads is found in a few of them, and told from another, whatever the lines\' lengths', async () => {
    // From 0 to 16,000 bytes of padding: from hundreds of lines a read down to four.
    const { records } = chained(JournalChain.empty(), [firstCheckpoint(), ...calls(2, 400, 'long', (n) => (n % 3 === 0 ? (n * 7_919) % 16_001 : n % 50))]);
    const last = records[400]!;
    const dir = await sinkDir();
    let reads = 0;
    const sink = createFileEvidenceSink({ dir }, {
      mkdir: (path, options) => fsp.mkdir(path, options),
      readdir: (path) => fsp.readdir(path),
      open: async (path, flags, mode) =>
        new Proxy(await fsp.open(path, flags, mode), {
          get: (target, prop) => {
            const value = Reflect.get(target, prop) as unknown;
            if (prop === 'read') reads += 1;
            return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
          },
        }),
    });
    await sink.write(records, signal());
    expect(evidenceFiles(dir)).toHaveLength(1);
    const windows = Buffer.byteLength(contents(dir)) / 65_536;
    expect(windows).toBeGreaterThan(10);
    // The one held last needs no read.
    for (const record of records.slice(0, 400)) {
      reads = 0;
      expect(await sink.write([record], signal())).toEqual({ ackedThroughSeq: 401 });
      // The halvings, then the stretch they leave: never the file as a whole.
      expect(reads, `record ${record.evidenceSeq}`).toBeLessThanOrEqual(Math.ceil(Math.log2(windows)) + 3);
      await expect(sink.write([{ ...record, hash: last.hash }], signal())).rejects.toThrow(`another record with evidenceSeq ${record.evidenceSeq} `);
    }
    await sink.close();
  }, 60_000);

  it('costs a normal write, and a replay of the record held last, no read of a file; a longer replay reads the files that have it', async () => {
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
    await sink.write(span(lost, 20, 20), signal());
    await sink.write(span(lost, 20, 25), signal());
    expect(opened).toEqual([]);
    await sink.write(span(lost, 11, 25), signal());
    expect(opened).toEqual([`r ${evidenceFileName(1)}`]);
    await sink.close();
    // A new instance reads the newest file's end, as it always did, and nothing more for a batch that goes on from it;
    // it flushes the directory once (Phase 22: whoever made the file may have died before that).
    opened.length = 0;
    const again = createFileEvidenceSink({ dir }, io);
    await again.write(span(lost, 26, 28), signal());
    await again.write(span(lost, 29, 30), signal());
    expect(opened).toEqual([`r+ ${evidenceFileName(1)}`, `a ${evidenceFileName(1)}`, 'r ']);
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

  it('the sink goes on, by the open instance and a new one, and a replay within the newest file needs none of them; one that reaches further is refused', async () => {
    const { dir, sink, names, first } = await archived((all) => all.slice(-1));
    const newest = first(names[names.length - 1]!);
    const again = fileEvidenceSink({ dir, maxFileBytes: SMALL_FILES });
    for (const instance of [sink, again]) {
      expect(await instance.write(span(lost, newest, newest), signal())).toEqual({ ackedThroughSeq: 25 });
      expect(await instance.write(span(lost, newest, 25), signal())).toEqual({ ackedThroughSeq: 25 });
      // Its last record is held; the first ones are in no file here.
      await expect(instance.write(span(lost, newest - 1, 25), signal())).rejects.toThrow(`can't tell whether it held the journal's record with evidenceSeq ${newest - 1}:`);
    }
    expect(await again.write(span(lost, newest, 30), signal())).toEqual({ ackedThroughSeq: 30 });
    await Promise.all([sink.close(), again.close()]);
  });

  it('with the two newest files in place, a replay just after a file change is a replay', async () => {
    const { sink, names, first } = await archived((all) => all.slice(-2));
    const [before, newest] = names.slice(-2).map(first) as [number, number];
    expect(await sink.write(span(lost, before, 25), signal())).toEqual({ ackedThroughSeq: 25 });
    expect(newest).toBeGreaterThan(before);
    await sink.close();
  });

  it('a replay that ends in a file moved away is refused, the new history or the old one, until the file is back', async () => {
    // The oldest files gone, and one from the middle gone.
    for (const keep of [(all: readonly string[]) => all.slice(-1), (all: readonly string[]) => all.filter((_, i) => i !== 1)]) {
      const { dir, sink, moved, back, first } = await archived(keep);
      const missing = first(moved[0]!);
      const through = first(moved[moved.length - 1]!) + 1;
      const before = contents(dir);
      for (const history of [lost, after]) {
        const refusal = await sink.write(span(history, 1, Math.min(through, KEPT)), signal()).then(() => undefined, (error: unknown) => error as Error);
        expect(refusal).toBeInstanceOf(EvidenceNumberError);
        expect(refusal!.message).toBe(
          `MCPack: the evidence file sink in ${dir} can't tell whether it held the journal's record with evidenceSeq ${missing}: its files go past ` +
            'that number, but none has the record, so it stored and acknowledged nothing of this batch. If old evidence files were moved away, put the ' +
            "one with that record back until the sink has caught up. If the journal's evidence went back (an accepted truncation, a restored backup or a " +
            'new journal), see docs/evidence.md, "Accepting the loss".',
        );
      }
      expect(contents(dir)).toBe(before);
      // Where the files left show another record, that is said: putting a file back wouldn't cure it.
      await expect(sink.write(span(after, 1, 25), signal())).rejects.toThrow('holds another record');
      back();
      expect(await sink.write(span(lost, 1, through), signal())).toEqual({ ackedThroughSeq: 25 });
      await expect(sink.write(span(after, 1, 25), signal())).rejects.toThrow('holds another record with evidenceSeq 11 ');
      await sink.close();
    }
  });

  it('a damaged line where the record should be is never a match', async () => {
    const dir = await sinkDir();
    const sink = fileEvidenceSink({ dir });
    await sink.write(lost, signal());
    const path = join(dir, evidenceFileName(1));
    const lines = readFileSync(path, 'utf8').split('\n');
    writeFileSync(path, lines.map((line, i) => (i === 11 ? 'x'.repeat(line.length) : line)).join('\n'));
    await expect(sink.write(span(lost, 8, 12), signal())).rejects.toThrow("can't tell whether it held the journal's record with evidenceSeq 12:");
    // It is no record's, so the records around it are still found.
    expect(await sink.write(span(lost, 8, 11), signal())).toEqual({ ackedThroughSeq: HELD });
    expect(await sink.write(span(lost, 13, 20), signal())).toEqual({ ackedThroughSeq: HELD });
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
      if (refused) await expect(answer).rejects.toThrow("can't tell whether it held the journal's record with evidenceSeq 1:");
      else expect(await answer).toEqual({ ackedThroughSeq: HELD });
    }
    await sink.close();
  });
});

describe('only what the files show to be held is acknowledged', () => {
  const missingFrom = (seq: number): string => `can't tell whether it held the journal's record with evidenceSeq ${seq}:`;

  it('a sink that got 1 to 5 and 9 to 12: a batch over the gap is refused though its last record is held; the ones beside it are replays', async () => {
    const dir = await sinkDir();
    const sink = fileEvidenceSink({ dir });
    await sink.write(span(lost, 1, 5), signal());
    await sink.write(span(lost, 9, 12), signal());
    expect(evidenceFiles(dir)).toEqual([evidenceFileName(1), evidenceFileName(9)]);
    const before = contents(dir);
    const again = fileEvidenceSink({ dir });
    for (const instance of [sink, again]) {
      for (const [from, to, missing] of [[4, 12, 6], [5, 10, 6], [6, 6, 6], [8, 9, 8], [7, 20, 7]] as const) {
        const refusal = await instance.write(span(lost, from, to), signal()).then(() => undefined, (error: unknown) => error as Error);
        expect(refusal, `${from} to ${to}`).toBeInstanceOf(EvidenceNumberError);
        expect(refusal!.message).toContain(missingFrom(missing));
      }
      for (const [from, to] of [[1, 5], [9, 12], [10, 11]] as const) expect(await instance.write(span(lost, from, to), signal())).toEqual({ ackedThroughSeq: 12 });
    }
    expect(contents(dir)).toBe(before);
    await Promise.all([sink.close(), again.close()]);
  });

  it('lines taken out of the middle of a file: every batch over them is refused, and every other replay is one', async () => {
    const { records } = chained(JournalChain.empty(), [firstCheckpoint(), ...calls(2, 400, 'cut', (n) => (n * 7_919) % 1_500)]);
    const dir = await sinkDir();
    const sink = fileEvidenceSink({ dir });
    await sink.write(records, signal());
    const path = join(dir, evidenceFileName(1));
    const lines = readFileSync(path, 'utf8').split('\n');
    writeFileSync(path, lines.filter((_, i) => i < 99 || i > 149).join('\n'));
    for (const [from, to] of [[90, 160], [99, 100], [100, 100], [150, 151], [120, 401]] as const) {
      await expect(sink.write(span(records, from, to), signal()), `${from} to ${to}`).rejects.toThrow(missingFrom(Math.max(from, 100)));
    }
    for (const [from, to] of [[1, 99], [99, 99], [151, 151], [152, 300], [151, 401]] as const) {
      expect(await sink.write(span(records, from, to), signal()), `${from} to ${to}`).toEqual({ ackedThroughSeq: 401 });
    }
    await sink.close();
  });

  it('a file whose lines don\'t rise one by one is read plainly before a replay is refused', async () => {
    const { records } = chained(JournalChain.empty(), [firstCheckpoint(), ...calls(2, 199, 'twice', () => 1_500)]);
    const lines = records.map((record) => JSON.stringify(record));
    const long = JSON.stringify({ ...records[100]!, note: 'x'.repeat(200_000) });
    // Two instances of an early build wrote 81 to 120 twice; a line far longer than a record; a stretch out of order.
    for (const text of [
      [...lines.slice(0, 120), ...lines.slice(80)],
      [...lines.slice(0, 100), long, ...lines.slice(101)],
      [...lines.slice(0, 50), ...lines.slice(60, 120), ...lines.slice(50, 60), ...lines.slice(120)],
    ]) {
      const dir = await sinkDir();
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(join(dir, evidenceFileName(1)), `${text.join('\n')}\n`, { mode: 0o600 });
      const sink = fileEvidenceSink({ dir });
      for (const record of records) expect(await sink.write([record], signal())).toEqual({ ackedThroughSeq: 200 });
      expect(await sink.write(records, signal())).toEqual({ ackedThroughSeq: 200 });
      await expect(sink.write([{ ...records[100]!, hash: records[0]!.hash }], signal())).rejects.toThrow('another record with evidenceSeq 101 ');
      await sink.close();
    }
    // 1 to 120, then 81 to 100 again as the last lines: halving lands in the second stretch, where 110 isn't.
    const dir = await sinkDir();
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, evidenceFileName(1)), `${[...lines.slice(0, 120), ...lines.slice(40, 120), ...lines.slice(40, 100)].join('\n')}\n`, { mode: 0o600 });
    writeFileSync(join(dir, evidenceFileName(150)), `${lines[149]!}\n`, { mode: 0o600 });
    const sink = fileEvidenceSink({ dir });
    for (const record of records.slice(0, 120)) expect(await sink.write([record], signal())).toEqual({ ackedThroughSeq: 150 });
    await expect(sink.write([records[120]!], signal())).rejects.toThrow(missingFrom(121));
    await sink.close();
  });

  it('the first new record must name the record held last as the one before it', async () => {
    const dir = await sinkDir();
    const sink = fileEvidenceSink({ dir });
    await sink.write(span(lost, 1, 20), signal());
    const before = contents(dir);
    // 21 of the other history: no number is used twice, and stored it would be a break nobody is told of.
    const again = fileEvidenceSink({ dir });
    for (const instance of [sink, again]) {
      const refusal = await instance.write(span(after, 21, 30), signal()).then(() => undefined, (error: unknown) => error as Error);
      expect(refusal).toBeInstanceOf(EvidenceNumberError);
      expect(refusal!.message).toContain('holds another record with evidenceSeq 20 than the journal has');
      expect(contents(dir)).toBe(before);
    }
    expect(await sink.write(span(lost, 21, 30), signal())).toEqual({ ackedThroughSeq: HELD });
    await Promise.all([sink.close(), again.close()]);
  });

  it('the newest file is empty (its first line was torn): the record before it is looked up; with none there, the batch is taken', async () => {
    const dir = await sinkDir();
    const first = fileEvidenceSink({ dir });
    await first.write(span(lost, 1, 20), signal());
    await first.close();
    writeFileSync(join(dir, evidenceFileName(21)), '', { mode: 0o600 });
    const sink = fileEvidenceSink({ dir });
    await expect(sink.write(span(after, 21, 25), signal())).rejects.toThrow('another record with evidenceSeq 20 ');
    expect(await sink.write(span(lost, 21, 25), signal())).toEqual({ ackedThroughSeq: 25 });
    await sink.close();
    expect(await seqs(dir)).toEqual(upTo(25));

    // A new directory whose first write was torn holds nothing that could speak against the batch.
    const fresh = await sinkDir();
    mkdirSync(fresh, { mode: 0o700 });
    writeFileSync(join(fresh, evidenceFileName(21)), '', { mode: 0o600 });
    const start = fileEvidenceSink({ dir: fresh });
    expect(await start.write(span(after, 21, 25), signal())).toEqual({ ackedThroughSeq: 25 });
    await start.close();
    expect(await seqs(fresh)).toEqual([21, 22, 23, 24, 25]);
  });

  it('a newest file replaced under its name while the sink has it open is opened again: what is acknowledged is in the directory', async () => {
    const dir = await sinkDir();
    const sink = fileEvidenceSink({ dir });
    await sink.write(span(lost, 1, 12), signal());
    const newest = join(dir, evidenceFileName(1));
    // Moved away, and a copy of the same size put back.
    renameSync(newest, `${dir}.moved`);
    copyFileSync(`${dir}.moved`, newest);
    expect(statSync(newest).size).toBe(statSync(`${dir}.moved`).size);
    expect(await sink.write(span(lost, 13, 14), signal())).toEqual({ ackedThroughSeq: 14 });
    expect(await seqs(dir)).toEqual(upTo(14));
    // The whole directory moved aside and copied back.
    renameSync(dir, `${dir}.aside`);
    cpSync(`${dir}.aside`, dir, { recursive: true });
    expect(await sink.write(span(lost, 15, 16), signal())).toEqual({ ackedThroughSeq: 16 });
    expect(await seqs(dir)).toEqual(upTo(16));
    // Another history's file of the same size is read again too, not trusted for what was held.
    const other = `${dir}.other`;
    const writer = fileEvidenceSink({ dir: other });
    await writer.write(span(after, 1, 16), signal());
    await writer.close();
    const size = statSync(newest).size;
    const text = readFileSync(join(other, evidenceFileName(1)), 'utf8');
    renameSync(newest, `${dir}.again`);
    writeFileSync(newest, text, { mode: 0o600 });
    await expect(sink.write(span(lost, 17, 18), signal())).rejects.toThrow('another record with evidenceSeq 16 ');
    expect([size, statSync(newest).size]).toEqual([size, Buffer.byteLength(text)]);
    await sink.close();
  });
});
