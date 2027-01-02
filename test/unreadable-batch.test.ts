/**
 * A batch that was written whole and that this version can't read, behind a broken one (ADR-001 §4.5; 19-FORMAT-DRAFT
 * §2.6): its header and its payload pass their checksums, and its flags, format, limits or framing are wrong. No crash
 * leaves one, so the two are damage and never one torn tail: a start refuses, `mcpack journal verify` exits 3, and the
 * discard list names the batch and what can be read of it.
 *
 * What a crash does leave stays a torn tail: `torn-tail-text.test.ts`.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { catchUpLocked, type JournalCursor } from '../src/journal/catch-up.js';
import { JournalChain } from '../src/journal/chain.js';
import { batchChecksum } from '../src/journal/checksum.js';
import { createFileOps, type FileOps } from '../src/journal/fileops.js';
import { HEADER_BYTES } from '../src/journal/format.js';
import { discardListAfter, inspectJournal, JournalDamagedError, JournalNewerFormatError, recover, type JournalReport } from '../src/journal/recover.js';
import { MCPACK_EXIT, runMcpackCli } from '../src/journal/tool.js';
import { faultFs } from './support/fault-fs.js';
import { callRecord, flipByte, JournalBuilder, nulOut, SETTING, smallJournal, stateRecord, withHeader, withNewerBatch, type BuiltBatch } from './support/journal-builder.js';

const ROOT = mkdtempSync(join(tmpdir(), 'mcpack-unreadable-batch-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const ops: FileOps = createFileOps();
const NOW = 1_765_300_000_000;

let made = 0;
function onDisk(bytes: Uint8Array): { readonly dir: string; readonly path: string } {
  const dir = join(ROOT, `j${(made += 1)}`);
  mkdirSync(join(dir, 'quarantine'), { recursive: true, mode: 0o700 });
  const path = join(dir, 'journal');
  writeFileSync(path, bytes, { mode: 0o600 });
  return { dir, path };
}

async function cli(argv: readonly string[], fileOps = ops): Promise<{ readonly code: number; readonly out: string }> {
  let out = '';
  const io = { write: (text: string): boolean => ((out += text), true) };
  return { code: await runMcpackCli([...argv], { stdout: io, stderr: io, now: () => NOW, fileOps }), out };
}

const accept = (dir: string, report: JournalReport): string[] => [
  'journal', 'accept-truncation', dir, '--after-seq', String(report.damage!.afterSeq), '--discard-digest', report.discardDigest!, '--yes',
];

/** Three good batches, one that will be broken, and a shorter one with a quota change and a call. */
function journalOf(): { readonly b: JournalBuilder; readonly broken: BuiltBatch; readonly last: BuiltBatch } {
  const b = smallJournal(3);
  const last = b.add([stateRecord('usage/last', { used: 1 }), callRecord(SETTING, 'dec_last')]);
  return { b, broken: b.batches[3]!, last };
}

/** `batch` with a header field or a payload byte changed by `edit`, and both checksums made right again. */
function forged(batch: BuiltBatch, edit: (bytes: Buffer) => void): Uint8Array {
  const bytes = Buffer.from(batch.bytes);
  edit(bytes);
  bytes.writeUInt32LE(batchChecksum(bytes.subarray(HEADER_BYTES)), 36);
  return withHeader(bytes, {});
}

/** The second frame's place in a batch's bytes. */
const secondFrame = (bytes: Buffer): number => HEADER_BYTES + 4 + bytes.readUInt32LE(HEADER_BYTES);

type Named = { readonly calls: readonly string[]; readonly quotaChanges: readonly string[] };
const ALL: Named = { calls: ['dec_last'], quotaChanges: ['usage/last'] };

/** Each way a whole batch can be unreadable: what is said of it, and what the discard list names of it (null: its header names no records). */
const WAYS: readonly (readonly [way: string, edit: (bytes: Buffer) => void, says: string, named: Named | null])[] = [
  ['unknown flags', (x) => x.writeUInt16LE(8, 6), 'has unknown flags 0x0008', ALL],
  ['bad framing from its first record on', (x) => x.writeUInt32LE(x.readUInt32LE(HEADER_BYTES) + 1, HEADER_BYTES), 'has invalid framing', { calls: [], quotaChanges: [] }],
  ['bad framing after its first record', (x) => x.writeUInt32LE(x.length, secondFrame(x)), 'has invalid framing', { calls: [], quotaChanges: ['usage/last'] }],
  ['a record fewer than its header says', (x) => x.writeUInt32LE(3, 20), 'has invalid framing', ALL],
  ['format 0', (x) => x.writeUInt16LE(0, 4), "has format 0, which this version doesn't read", ALL],
  ['a format whose number text could spell', (x) => x.writeUInt16LE(0x6161, 4), "has format 24929, which this version doesn't read", ALL],
  ['the highest format', (x) => x.writeUInt16LE(0xffff, 4), "has format 65535, which this version doesn't read", ALL],
  ['no records by its header', (x) => x.writeUInt32LE(0, 20), "has a header outside the format's limits", null],
];

/** Each way to break the batch before it that alone is a torn tail: the bytes left of it. */
const BREAKS: readonly (readonly [how: string, left: (batch: Uint8Array) => Uint8Array])[] = [
  ['whose header fails its checksum', (x) => flipByte(x, 20)],
  ['whose header is lost', (x) => nulOut(x, 0, HEADER_BYTES)],
  ['of NULs only', (x) => nulOut(x, 0, x.length)],
  ['cut inside its header', (x) => x.subarray(0, 20)],
  ['cut inside its payload', (x) => x.subarray(0, 100)],
];

describe('a whole batch that this version cannot read, behind a broken one, is damage', () => {
  it.each(BREAKS)('without one behind it, a batch %s is a torn tail', async (_how, left) => {
    const { b, broken } = journalOf();
    const rest = left(broken.bytes);
    const { path } = onDisk(Buffer.concat([b.bytes().subarray(0, broken.offset), rest]));
    expect(await inspectJournal(path, ops)).toMatchObject({ damage: null, tornTail: { offset: broken.offset, bytes: rest.length } });
  });

  it.each(BREAKS.flatMap(([how, left]) => WAYS.map((way) => [way[0], how, left, way] as const)))('%s, behind a batch %s', async (_way, _how, left, [, edit, says, named]) => {
    const { b, broken, last } = journalOf();
    const before = Buffer.concat([b.bytes().subarray(0, broken.offset), left(broken.bytes)]);
    const bytes = Buffer.concat([before, forged(last, edit)]);
    const { dir, path } = onDisk(bytes);
    const report = await inspectJournal(path, ops);
    expect(report.tornTail).toBeNull();
    expect(report.damage).toMatchObject({ offset: broken.offset, afterSeq: broken.firstSeq - 1 });
    expect(report.damage!.description).toMatch(new RegExp(`, and a whole batch follows it, at byte offset ${before.length}, that ${says}$`));
    // What the list names of it: its place, its records and what can be read of them.
    const entry = { offset: before.length, bytes: last.length, firstSeq: last.firstSeq, writer: last.writer, time: last.time, holds: [], approvals: [], ...named };
    expect(report.discard!.batches).toMatchObject(named === null ? [] : [entry]);

    // A start refuses with the same text, and leaves the file as it was.
    const refusal = await recover(path, ops).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(JournalDamagedError);
    expect((refusal as Error).message).toBe(report.message);
    expect(readFileSync(path).equals(bytes)).toBe(true);
    expect(readdirSync(join(dir, 'quarantine'))).toEqual([]);

    const verify = await cli(['journal', 'verify', dir]);
    expect(verify.code).toBe(MCPACK_EXIT.invalid);
    expect(verify.out).toContain(`${report.damage!.description}.\nAccepting a truncation discards ${named === null ? 'no acknowledged batches:' : '1 acknowledged batch, seq '}`);
    expect(verify.out.includes(`    it ${says}, so it may have recorded more than is named here\n`)).toBe(named !== null);
    expect(verify.out).not.toContain('no calls, holds, approvals or quota changes');

    // The printed truncation is taken: a gap record, and the cut bytes kept.
    expect((await cli(accept(dir, report))).code).toBe(MCPACK_EXIT.ok);
    let gap: unknown;
    expect(await recover(path, ops, { onBatch: ({ records }) => void (gap = records[0]) })).toMatchObject({ status: 'clean', headSeq: broken.firstSeq });
    expect((gap as { record: object }).record).toMatchObject({ phase: 'gap', cause: 'accepted_truncation', lastGoodSeq: broken.firstSeq - 1, discardedBytes: bytes.length - broken.offset });
    expect(readFileSync(join(dir, 'quarantine', readdirSync(join(dir, 'quarantine'))[0]!)).equals(bytes.subarray(broken.offset))).toBe(true);
  });

  it('only with both checksums right: with either one wrong the two are a torn tail, as before', async () => {
    const { b, broken, last } = journalOf();
    const head = flipByte(b.bytes(), broken.offset + 20).subarray(0, last.offset);
    const flagged = forged(last, (x) => x.writeUInt16LE(8, 6));
    for (const left of [flipByte(flagged, 41), flipByte(flagged, flagged.length - 1), flagged.subarray(0, flagged.length - 1)]) {
      const { path } = onDisk(Buffer.concat([head, left]));
      expect(await recover(path, ops, { now: () => NOW })).toMatchObject({ status: 'repaired', gap: { lastGoodSeq: broken.firstSeq - 1 } });
      expect(statSync(path).size).toBe(broken.offset);
    }
  });

  it('a last byte that never reached the file counts as missing, also right after a batch of the same length was read', async () => {
    const b = smallJournal(2);
    const twin = (): BuiltBatch => b.add([stateRecord('usage/a', 1), callRecord(SETTING, 'dec_a')]);
    const [read, broken, last] = [twin(), twin(), twin()];
    expect(last.length).toBe(read.length);
    const flagged = forged(last, (x) => x.writeUInt16LE(8, 6));
    const bytes = Buffer.concat([flipByte(b.bytes(), broken.offset + 20).subarray(0, last.offset), flagged.subarray(0, last.length - 1)]);
    expect(await inspectJournal(onDisk(bytes).path, ops)).toMatchObject({ damage: null, tornTail: { offset: broken.offset } });
  });

  it('the first of several is named, and each is listed', async () => {
    const { b, broken, last } = journalOf();
    const second = b.batches[2]!;
    const [one, two] = [forged(broken, (x) => x.writeUInt16LE(8, 6)), forged(last, (x) => x.writeUInt16LE(0, 4))];
    const report = await inspectJournal(onDisk(Buffer.concat([flipByte(b.bytes(), second.offset + 20).subarray(0, broken.offset), one, two])).path, ops);
    expect(report.damage!.description).toMatch(new RegExp(`at byte offset ${broken.offset}, that has unknown flags 0x0008$`));
    expect(report.discard!.batches.map((x) => x.offset)).toEqual([broken.offset, last.offset]);
  });

  it.each([0, 8])('a batch with flags %i and a time that no date has is listed with the number', async (flags) => {
    const { b, broken, last } = journalOf();
    const far = withHeader(last.bytes, { flags, time: BigInt(Number.MAX_SAFE_INTEGER) });
    const { dir } = onDisk(Buffer.concat([flipByte(b.bytes(), broken.offset + 20).subarray(0, last.offset), far]));
    const verify = await cli(['journal', 'verify', dir]);
    expect(verify.code).toBe(MCPACK_EXIT.invalid);
    expect(verify.out).toContain(`, writer 1, byte offset ${last.offset}, time ${Number.MAX_SAFE_INTEGER}:\n    calls: dec_last\n`);
  });

  it("a newer MCPack's batch is never one of them: the newer-version refusal, and no entry in a list", async () => {
    const b = smallJournal(2);
    const broken = b.batches[2]!;
    const { bytes, newer } = withNewerBatch(b);
    const { path } = onDisk(flipByte(bytes, broken.offset + 20));
    await expect(recover(path, ops)).rejects.toMatchObject({ constructor: JournalNewerFormatError, offset: newer.offset });
    expect((await discardListAfter(path, broken.firstSeq - 1, ops)).list.batches).toEqual([]);
  });

  it('a running copy that meets the two stops: it neither repairs them nor goes on', async () => {
    const { b, broken, last } = journalOf();
    const bytes = Buffer.concat([flipByte(b.bytes(), broken.offset + 20).subarray(0, last.offset), forged(last, (x) => x.writeUInt16LE(8, 6))]);
    const { path } = onDisk(bytes);
    const fd = await ops.open(path, 'r+');
    const { dev, ino } = statSync(path);
    const cursor: JournalCursor = { fd, identity: { dev, ino }, offset: 0, chain: JournalChain.empty() };
    const caught = catchUpLocked(cursor, { path, fileOps: ops, now: () => NOW, onBatch: () => undefined, onReplaced: () => undefined });
    await expect(caught).rejects.toMatchObject({ code: 'JOURNAL_DAMAGED', message: expect.stringContaining('has unknown flags 0x0008') as string });
    await ops.close(fd);
    expect(readFileSync(path).equals(bytes)).toBe(true);
  });

  it('a truncation stopped between its flush and its cut is refused again, and the new list is accepted', async () => {
    const { b, broken, last } = journalOf();
    const bytes = Buffer.concat([flipByte(b.bytes(), broken.offset + 20).subarray(0, last.offset), forged(last, (x) => x.writeUInt16LE(8, 6))]);
    const { dir, path } = onDisk(bytes);
    const first = await cli(accept(dir, await inspectJournal(path, ops)), createFileOps(faultFs().fail('ftruncate', 'EIO').raw));
    expect(first.code).toBe(MCPACK_EXIT.io);
    await expect(recover(path, ops)).rejects.toBeInstanceOf(JournalDamagedError);
    const again = await inspectJournal(path, ops);
    expect(again.discard!.batches).toMatchObject([{ offset: last.offset, calls: ['dec_last'] }]);
    expect((await cli(accept(dir, again))).code).toBe(MCPACK_EXIT.ok);
    expect(await recover(path, ops)).toMatchObject({ status: 'clean' });
  });
});

describe('the discard list of damage that was refused before', () => {
  const list = async (bytes: Uint8Array): Promise<readonly [why: string, offsets: readonly number[], digest: string]> => {
    const report = await inspectJournal(onDisk(bytes).path, ops);
    return [report.damage!.description.replace(/^.*?(, and |$)/, ''), report.discard!.batches.map((x) => x.offset), report.discardDigest!.slice(0, 23)];
  };

  it('is the same, digest included, when no unreadable batch is behind it', async () => {
    const { b, broken, last } = journalOf();
    const full = b.bytes();
    const second = b.batches[2]!;
    // The digests are those of the code before this file's change.
    expect(await list(flipByte(full, second.offset + 20))).toEqual(['valid batches follow it', [broken.offset, last.offset], 'sha384:3290a215c7eeb720']);
    expect(await list(flipByte(full, second.offset + 60))).toEqual(['valid batches follow it', [broken.offset, last.offset], 'sha384:3290a215c7eeb720']);
    // In its own place, where the damage line describes it, such a batch isn't listed.
    expect(await list(Buffer.concat([full.subarray(0, last.offset), forged(last, (x) => x.writeUInt16LE(8, 6))]))).toEqual(['', [], 'sha384:6820cdb63fa3853a']);
  });

  it('names an unreadable batch too when one is behind it, in the order of the file', async () => {
    const { b, broken, last } = journalOf();
    const second = b.batches[2]!;
    const flagged = forged(broken, (x) => x.writeUInt16LE(8, 6));
    const bytes = Buffer.concat([flipByte(b.bytes(), second.offset + 20).subarray(0, broken.offset), flagged, last.bytes]);
    expect((await list(bytes)).slice(0, 2)).toEqual(['valid batches follow it', [broken.offset, last.offset]]);
  });

  it('still names a complete batch inside the payload of an unreadable one', async () => {
    const { b, broken, last } = journalOf();
    const around = forged(last, () => undefined).subarray(0, HEADER_BYTES);
    const outer = Buffer.concat([around, last.bytes]);
    outer.writeUInt32LE(last.length, 24);
    outer.writeUInt32LE(batchChecksum(last.bytes), 36);
    const bytes = Buffer.concat([flipByte(b.bytes(), broken.offset + 20).subarray(0, last.offset), withHeader(outer, {})]);
    expect((await list(bytes)).slice(0, 2)).toEqual(['valid batches follow it', [last.offset, last.offset + HEADER_BYTES]]);
  });
});
