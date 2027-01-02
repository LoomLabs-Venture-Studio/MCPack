/**
 * Text a caller chose never decides how a torn or damaged tail is judged (ADR-001 §4.5; 19-FORMAT-DRAFT §2.6; 21A
 * contracts draft §4).
 *
 * The journal holds goals, tool names, arguments and other strings as they were sent, and its checksums have no key.
 * So the search behind a broken batch must take nothing in a payload for a batch header:
 * - every field that carries such text, with its batch cut at every byte, its header torn, or any of its blocks lost;
 * - the same text in whole batches behind damage: the discard list and its digest are those of any other text;
 * - every way of reading a journal: startup, another copy's catch-up, and the `mcpack journal` commands.
 * What the search is for stays: real whole batches, and a newer MCPack's, are found behind a broken one, also where
 * bytes are missing from it. The reads a search makes are counted, not timed.
 */
import { crc32 } from 'node:zlib';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { canonicalise } from '../src/canonical.js';
import { catchUpFresh, catchUpLocked, type JournalCursor } from '../src/journal/catch-up.js';
import { JournalChain, type UnchainedRecord } from '../src/journal/chain.js';
import { createFileOps, type FileOps } from '../src/journal/fileops.js';
import { encodeRecord, FORMAT_VERSION, HEADER_BYTES, READ_FORMATS } from '../src/journal/format.js';
import { discardListAfter, inspectJournal, JournalDamagedError, JournalNewerFormatError, lookForNewerFormat, recover, type JournalReport } from '../src/journal/recover.js';
import { MCPACK_EXIT, runMcpackCli } from '../src/journal/tool.js';
import { faultFs } from './support/fault-fs.js';
import { LIKE_A_HEADER } from './support/header-text.js';
import { callRecord, digestTag, eventRecord, flipByte, JournalBuilder, keyedTag, nulOut, SETTING, smallJournal, stateRecord, withHeader, withNewerBatch, type BuiltBatch } from './support/journal-builder.js';

const ROOT = mkdtempSync(join(tmpdir(), 'mcpack-torn-text-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const ops: FileOps = createFileOps();
const NOW = 1_765_300_000_000;
const BLOCK = 512;

/** Text whose bytes pass a header's checksum when the block after them never reached the disk. */
const BEFORE_A_LOST_BLOCK = 'MCJ1aaaaaaaaaaaaaaaaaaaaaaaacnbkgliicaaa';
/** Text whose bytes pass it when the block after its 20 characters is lost: then an empty payload's checksum is right too. */
const BEFORE_A_LOST_BLOCK_WHOLE = 'MCJ1ibmcdghikaaaaaaa';
/** Text whose bytes pass it at a record's end, together with the start of a 512-byte state record after it. */
const BEFORE_A_RECORD = 'MCJ1aaaabbbonnbakaaaaa';
/** The same with the length before that record in the last bytes of a header's time. */
const LATE_BEFORE_A_RECORD = 'MCJ1n`j`kajkaaaaaaaaaaaaaaaaaa';
const NEUTRAL = 'z'.repeat(LIKE_A_HEADER.length);

const APPROVAL = { decision: 'approve', approverKey: keyedTag(SETTING.alg, SETTING.principalKeyId), statementDigest: digestTag(SETTING.alg), actionDigest: digestTag(SETTING.alg) };

/** Each place in the journal's records where a string from outside the gate can stand in clear. */
const FIELDS: readonly (readonly [name: string, record: (text: string) => UnchainedRecord])[] = [
  ["a plan's goal", (t) => stateRecord('plan/p1', { v: 2, goal: `pay ${t} now`, status: 'approved', tools: ['pay'] })],
  ["a plan's tools and targets", (t) => stateRecord('plan/p1', { v: 2, goal: 'pay', limits: { [t]: { calls: 1, measure: 1 } }, targets: { [t]: [t] }, tools: [t] })],
  ["a hold's tenant and facts", (t) => stateRecord('holds/h1', { v: 2, tenant: t, facts: { target: t }, approverRole: t })],
  ['a state key', (t) => stateRecord(`usage/${t}`, { used: 1 })],
  ['a state value', (t) => stateRecord('usage/a', t)],
  ["an event's fields", (t) => eventRecord(t)],
  ['an unknown tool name', (t) => callRecord(SETTING, 'dec_t', { phase: 'denied', extra: { tool: t, outcome: 'deny' } })],
  ['decision, plan and hold IDs', (t) => callRecord(SETTING, t, { holdId: t, extra: { planId: t } })],
  ['role, rule IDs and delegation', (t) => callRecord(SETTING, 'dec_t', { extra: { role: t, rulesFired: [t], delegation: [t] } })],
  ['the facts of a call', (t) => callRecord(SETTING, 'dec_t', { extra: { facts: { target: t, [t]: 1 } } })],
  ['arguments and their names', (t) => callRecord(SETTING, 'dec_t', { extra: { args: { note: t, [t]: [t, { [t]: t }] } } })],
  ['_meta names and values', (t) => callRecord(SETTING, 'dec_t', { extra: { meta: { received: [t], dropped: 0, hash: null, values: { [t]: t } } } })],
  ['upstream, engine and an approval', (t) => callRecord(SETTING, 'dec_t', { extra: { upstream: t, engine: { name: t, version: t }, approval: { ...APPROVAL, reason: t, attestation: t, resultRef: t, proofRef: t } } })],
];

/** A two-batch journal and, last, one batch holding `text` in `field`, between two other records. */
function journalWithText(record: (text: string) => UnchainedRecord, text: string, format = FORMAT_VERSION): { readonly bytes: Uint8Array; readonly last: BuiltBatch } {
  const b = smallJournal(1);
  const last = b.add([stateRecord('usage/before', { used: 1 }), record(text), stateRecord('usage/after', { used: 2 })]);
  // Another format's journal of the same records: only the headers name it.
  return { bytes: format === FORMAT_VERSION ? b.bytes() : Buffer.concat(b.batches.map((batch) => withHeader(batch.bytes, { format }))), last };
}

/** Read-only file operations over `bytes`; `reads` counts `readAt`s. */
function memory(bytes: Uint8Array): { readonly ops: FileOps; reads: number } {
  const counted = { reads: 0 } as { ops: FileOps; reads: number };
  counted.ops = {
    open: async () => 3,
    close: async () => undefined,
    stat: async () => ({ size: bytes.length, isFile: () => true }),
    readAt: async (_fd: number, into: Uint8Array, at: number) => {
      counted.reads += 1;
      const part = bytes.subarray(at, at + into.length);
      into.set(part);
      return part.length;
    },
  } as unknown as FileOps;
  return counted;
}

const inspect = (bytes: Uint8Array): Promise<JournalReport> => inspectJournal('journal', memory(bytes).ops);

let made = 0;
/** A journal directory on disk holding `bytes`. */
function onDisk(bytes: Uint8Array): { readonly dir: string; readonly path: string } {
  const dir = join(ROOT, `j${(made += 1)}`);
  mkdirSync(join(dir, 'quarantine'), { recursive: true, mode: 0o700 });
  const path = join(dir, 'journal');
  writeFileSync(path, bytes, { mode: 0o600 });
  return { dir, path };
}

/** What the tail of each of `tails` is judged to be, when it isn't a torn tail from `offset` to the end, or when a look without a lock takes it for a newer version's. */
async function misjudged(offset: number, tails: Iterable<readonly [what: string, bytes: Uint8Array]>): Promise<string[]> {
  const wrong: string[] = [];
  for (const [what, bytes] of tails) {
    const report = await inspect(bytes);
    const torn = report.tornTail;
    if (report.damage !== null || torn?.offset !== offset || torn.bytes !== bytes.length - offset) wrong.push(`${what}: ${report.damage?.description ?? JSON.stringify(torn)}`);
    if ((await lookForNewerFormat('journal', memory(bytes).ops)) !== null) wrong.push(`${what}: a newer version's, by the look`);
  }
  return wrong;
}

/** Every way `last`, the last batch of `bytes`, can be left torn: cut anywhere, its header torn, or any of its blocks lost. */
function* tornWays(bytes: Uint8Array, last: BuiltBatch): Generator<readonly [string, Uint8Array]> {
  const { offset, length } = last;
  for (let n = 1; n < length; n += 1) yield [`cut after ${n} bytes`, bytes.subarray(0, offset + n)];
  // The header lost or garbled, with the payload whole, and cut at every byte.
  yield ['no header', nulOut(bytes, offset, HEADER_BYTES)];
  for (const at of [0, 5, 13, 41]) yield [`header byte ${at} wrong`, flipByte(bytes, offset + at)];
  const headless = nulOut(bytes, offset, HEADER_BYTES);
  for (let n = HEADER_BYTES + 1; n < length; n += 1) yield [`no header, cut after ${n} bytes`, headless.subarray(0, offset + n)];
  // Blocks reach a disk in any order: every set of lost ones but none and all.
  const first = Math.floor(offset / BLOCK);
  const blocks = Math.floor((offset + length - 1) / BLOCK) - first + 1;
  for (let lost = 1; lost < 2 ** blocks - 1; lost += 1) {
    const left = Uint8Array.from(bytes);
    for (let k = 0; k < blocks; k += 1) if (((lost >> k) & 1) === 1) left.fill(0, Math.max(offset, (first + k) * BLOCK), Math.min(offset + length, (first + k + 1) * BLOCK));
    yield [`lost blocks ${lost.toString(2)}`, left];
  }
}

describe("a torn batch is a torn tail whatever a caller's text in it says", () => {
  it.each(FIELDS)('%s', { timeout: 60_000 }, async (_name, record) => {
    const { bytes, last } = journalWithText(record, LIKE_A_HEADER);
    // As is in the journal, and the journal is whole.
    expect(Buffer.from(bytes).includes(LIKE_A_HEADER)).toBe(true);
    expect(await inspect(bytes)).toMatchObject({ damage: null, tornTail: null });
    expect(await lookForNewerFormat('journal', memory(bytes).ops)).toBeNull();
    // The look does read these files: a newer batch behind the same text is found.
    expect(await lookForNewerFormat('journal', memory(Buffer.concat([bytes, withHeader(last.bytes, { format: FORMAT_VERSION + 1 })])).ops)).toMatchObject({ offset: bytes.length });
    expect(await misjudged(last.offset, tornWays(bytes, last))).toEqual([]);
  });

  it.each(READ_FORMATS.filter((format) => format !== FORMAT_VERSION))('in a journal of format %i too, which this version still reads', { timeout: 60_000 }, async (format) => {
    for (const [name, record] of FIELDS.filter(([name]) => ['a state value', "an event's fields", 'arguments and their names'].includes(name))) {
      const { bytes, last } = journalWithText(record, LIKE_A_HEADER, format);
      expect(Buffer.from(bytes).readUInt16LE(last.offset + 4), name).toBe(format);
      expect(await inspect(bytes), name).toMatchObject({ damage: null, tornTail: null });
      expect(await lookForNewerFormat('journal', memory(Buffer.concat([bytes, withHeader(last.bytes, { format: FORMAT_VERSION + 1 })])).ops), name).toMatchObject({ offset: bytes.length });
      expect(await misjudged(last.offset, tornWays(bytes, last)), name).toEqual([]);
    }
  });

  it('text that ends where a lost block begins, and a marker with one byte before it', async () => {
    // The state value moves by one byte at a time, so each text meets a block's end at each of its bytes.
    for (const text of [BEFORE_A_LOST_BLOCK, BEFORE_A_LOST_BLOCK_WHOLE, LIKE_A_HEADER]) {
      const wrong: string[] = [];
      for (let pad = 0; pad < BLOCK; pad += 1) {
        const { bytes, last } = journalWithText((t) => stateRecord('usage/a', 'x'.repeat(pad) + t), text);
        const at = Buffer.from(bytes).indexOf(text);
        const end = Math.ceil((at + 1) / BLOCK) * BLOCK;
        if (end > at + HEADER_BYTES || end >= bytes.length) continue;
        const lost = nulOut(nulOut(bytes, last.offset, HEADER_BYTES), end, Math.min(BLOCK, bytes.length - end));
        wrong.push(...(await misjudged(last.offset, [[`${end - at} bytes before the block's end`, lost]])));
      }
      expect(wrong).toEqual([]);
    }
    // Only a byte outside text could follow a marker by one: the checksum of what is left is never NUL.
    for (let byte = 0; byte < 256; byte += 1) {
      const left = Buffer.alloc(40);
      left.write('MCJ1', 'latin1');
      left[4] = byte;
      expect(crc32(left)).not.toBe(0);
    }
  });

  it("text at a record's end, read together with the next record's start", async () => {
    const make = (text: string, pad: number): { readonly bytes: Uint8Array; readonly last: BuiltBatch } => {
      const b = smallJournal(1);
      const last = b.add([stateRecord('usage/a', text), stateRecord('usage/b', 'x'.repeat(pad))]);
      return { bytes: b.bytes(), last };
    };
    for (const text of [BEFORE_A_RECORD, LATE_BEFORE_A_RECORD]) {
      const pad = 512 - encodeRecord(make(text, 0).last.records[1]!).length;
      const { bytes, last } = make(text, pad);
      const at = Buffer.from(bytes).indexOf(text);
      expect(crc32(bytes.subarray(at, at + 40))).toBe(Buffer.from(bytes).readUInt32LE(at + 40));
      expect(await misjudged(last.offset, tornWays(bytes, last))).toEqual([]);
      // It isn't even looked at as a batch: the search reads what it reads for any other text.
      const [crafted, plain] = [memory(nulOut(bytes, last.offset, HEADER_BYTES)), memory(nulOut(make('z'.repeat(text.length), pad).bytes, last.offset, HEADER_BYTES))];
      for (const { ops } of [crafted, plain]) expect((await inspectJournal('journal', ops)).tornTail).not.toBeNull();
      expect(crafted.reads).toBe(plain.reads);
    }
  });

  it("a whole batch's bytes sent as text are escaped, so they are no batch behind a broken one", async () => {
    // Of every format this version reads, and of a newer one.
    for (const format of [...READ_FORMATS, FORMAT_VERSION + 1]) {
      const batch = withHeader(smallJournal(1).batches[1]!.bytes, { format });
      const { bytes, last } = journalWithText((t) => stateRecord('usage/a', t), Buffer.from(batch).toString('latin1'));
      expect(await misjudged(last.offset, [['no header', nulOut(bytes, last.offset, HEADER_BYTES)], ['cut', bytes.subarray(0, bytes.length - 1)]])).toEqual([]);
    }
  });

  it('no byte below a space is in canonical JSON, whatever the text: what the search rests on', () => {
    let all = '';
    for (let code = 0; code <= 0x10ffff; code += 1) if (code < 0xd800 || code > 0xdfff) all += String.fromCodePoint(code);
    const bytes = Buffer.from(canonicalise({ [all]: all }), 'utf8');
    expect(bytes.reduce((least, byte) => Math.min(least, byte), 0xff)).toBe(0x20);
  });
});

describe('every way of reading a journal', () => {
  const goal = FIELDS[0]![1];
  /** The journal cut 20 bytes before the end of its last batch, which holds the text. */
  function cutShort(): { readonly bytes: Uint8Array; readonly last: BuiltBatch } {
    const { bytes, last } = journalWithText(goal, LIKE_A_HEADER);
    return { bytes: bytes.subarray(0, bytes.length - 20), last };
  }

  it('startup repairs the tail: the cut bytes in quarantine, a gap record, and the next start is clean', async () => {
    const { bytes, last } = cutShort();
    const { dir, path } = onDisk(bytes);
    const result = await recover(path, ops, { now: () => NOW });
    expect(result).toMatchObject({ status: 'repaired', gap: { lastGoodSeq: last.firstSeq - 1, discardedBytes: last.length - 20 } });
    expect(readFileSync(join(dir, result.gap!.quarantineFile))).toEqual(Buffer.from(bytes.subarray(last.offset)));
    expect(statSync(path).size).toBe(last.offset);
    expect(await recover(path, ops)).toMatchObject({ status: 'clean', gap: null });
  });

  it("another copy's catch-up: the unlocked read stops at the torn batch, and the one under the lock repairs it", async () => {
    const { bytes, last } = cutShort();
    const { path } = onDisk(bytes);
    const chain = JournalChain.empty();
    const fd = await ops.open(path, 'r+');
    const { dev, ino } = statSync(path);
    const cursor: JournalCursor = { fd, identity: { dev, ino }, offset: 0, chain };
    const options = { path, fileOps: ops, now: () => NOW, onBatch: () => undefined, onReplaced: () => undefined };
    expect(await catchUpFresh(cursor, options)).toEqual({ batches: 2, replaced: false, gap: null });
    expect(cursor.offset).toBe(last.offset);
    expect(await catchUpLocked(cursor, options)).toMatchObject({ batches: 0, gap: { cause: 'torn_tail', discardedBytes: last.length - 20 } });
    await ops.close(fd);
  });

  it('mcpack journal: verify reports an incomplete batch, clock-reset asks for a start first, restore takes such a backup', async () => {
    const run = async (...argv: string[]): Promise<{ code: number; out: string }> => {
      let out = '';
      const write = (text: string): boolean => ((out += text), true);
      return { code: await runMcpackCli(['journal', ...argv], { stdout: { write }, stderr: { write }, now: () => NOW }), out };
    };
    const { bytes } = cutShort();
    const { dir, path } = onDisk(bytes);
    const verify = await run('verify', dir, '--json');
    expect(verify.code).toBe(MCPACK_EXIT.ok);
    expect(JSON.parse(verify.out)).toMatchObject({ damage: null, tail: { bytes: cutShort().last.length - 20 } });
    const reset = await run('clock-reset', dir, '--yes');
    expect(reset.code).toBe(MCPACK_EXIT.refused);
    expect(reset.out).toContain('the journal ends in an incomplete batch');
    expect(readFileSync(path)).toEqual(Buffer.from(bytes));
    const target = onDisk(smallJournal(1).bytes());
    const restore = await run('restore', target.dir, '--from', dir, '--yes');
    expect([restore.code, restore.out]).toEqual([MCPACK_EXIT.ok, expect.any(String)]);
    expect(readFileSync(target.path)).toEqual(Buffer.from(bytes));
  });

  it('damage with the text in the damaged batch and in whole ones after it: the discard list is what any other text gives, and accept-truncation accepts it', async () => {
    /** Batches 2 to 4 hold `text`; a byte of batch 2's payload, or its whole header, is wrong. */
    const damaged = (text: string, how: 'payload' | 'header'): { readonly bytes: Uint8Array; readonly b: JournalBuilder } => {
      const b = smallJournal(1);
      for (let i = 0; i < 3; i += 1) b.add([goal(text), callRecord(SETTING, `dec_x${i}`)]);
      const at = b.batches[2]!.offset;
      return { b, bytes: how === 'payload' ? flipByte(b.bytes(), at + HEADER_BYTES + 9) : nulOut(b.bytes(), at, HEADER_BYTES) };
    };
    for (const how of ['payload', 'header'] as const) {
      const [crafted, plain] = [damaged(LIKE_A_HEADER, how), damaged(NEUTRAL, how)];
      const [report, other] = [await inspect(crafted.bytes), await inspect(plain.bytes)];
      expect(report.damage).toEqual(other.damage);
      expect(report.damage).toMatchObject({ offset: crafted.b.batches[2]!.offset, afterSeq: crafted.b.batches[1]!.lastSeq });
      expect(report.discard!.batches.map((x) => x.offset)).toEqual([crafted.b.batches[3]!.offset, crafted.b.batches[4]!.offset]);
      expect(report.discard!.batches.map((x) => x.calls)).toEqual([['dec_x1'], ['dec_x2']]);
      const { dir, path } = onDisk(crafted.bytes);
      const refusal = await recover(path, ops).catch((e: unknown) => e);
      expect(refusal).toBeInstanceOf(JournalDamagedError);
      const { digest } = await discardListAfter(path, report.damage!.afterSeq, ops);
      expect((refusal as JournalDamagedError).discardDigest).toBe(digest);
      const sink = { write: () => true };
      const argv = ['journal', 'accept-truncation', dir, '--after-seq', String(report.damage!.afterSeq), '--discard-digest', digest, '--yes'];
      expect(await runMcpackCli(argv, { stdout: sink, stderr: sink, now: () => NOW })).toBe(MCPACK_EXIT.ok);
      expect(await recover(path, ops)).toMatchObject({ status: 'clean' });
      expect(readdirSync(join(dir, 'quarantine'))).toHaveLength(1);
    }
  });
});

describe('an offline write stopped between its flush and its cut', () => {
  it('leaves old payload right after the new batch: at every alignment that is damage, which accept-truncation then accepts', { timeout: 60_000 }, async () => {
    const kinds = new Set<string>();
    for (let pad = 0; pad < HEADER_BYTES; pad += 1) {
      const b = smallJournal(1);
      const goal = (i: number) => stateRecord(`plan/p${i}`, { v: 2, goal: 'p'.repeat(pad) + LIKE_A_HEADER.repeat(40), status: 'approved', tools: ['pay'] });
      const hurt = b.add([goal(1), callRecord(SETTING, 'dec_a')]);
      b.add([goal(2)]);
      const { dir, path } = onDisk(flipByte(b.bytes(), hurt.offset + 60));
      const before = await inspectJournal(path, ops);
      const accept = async (report: JournalReport, fileOps: FileOps): Promise<number> => {
        const sink = { write: () => true };
        const argv = ['journal', 'accept-truncation', dir, '--after-seq', String(report.damage!.afterSeq), '--discard-digest', report.discardDigest!, '--yes'];
        return runMcpackCli(argv, { stdout: sink, stderr: sink, now: () => NOW, fileOps });
      };
      // The gap batch is written and flushed; the cut fails.
      expect(await accept(before, createFileOps(faultFs().fail('ftruncate', 'EIO').raw))).not.toBe(MCPACK_EXIT.ok);
      const stopped = readFileSync(path);
      await expect(recover(path, ops), `pad ${pad}`).rejects.toBeInstanceOf(JournalDamagedError);
      expect(readFileSync(path)).toEqual(stopped);
      const report = await inspectJournal(path, ops);
      kinds.add(report.damage!.kind);
      // Another copy's read stops there too, without calling it a newer MCPack's.
      const fd = await ops.open(path, 'r');
      const { dev, ino } = statSync(path);
      const cursor: JournalCursor = { fd, identity: { dev, ino }, offset: 0, chain: JournalChain.empty() };
      await catchUpFresh(cursor, { path, fileOps: ops, now: () => NOW, onBatch: () => undefined, onReplaced: () => undefined });
      expect(cursor.offset).toBe(report.damage!.offset);
      await ops.close(fd);
      expect(await accept(report, ops), `pad ${pad}`).toBe(MCPACK_EXIT.ok);
      expect(await recover(path, ops)).toMatchObject({ status: 'clean' });
    }
    // One alignment puts the text's header exactly at the new batch's end.
    expect(kinds).toContain('format');
  });
});

describe('what the search is for', () => {
  it("a newer MCPack's batch is found behind a torn or damaged batch full of such text, whatever its number to 8,191", async () => {
    for (const format of [FORMAT_VERSION + 1, 31, 32, 255, 256, 0x1f7e, 0x1fff]) {
      const b = smallJournal(1);
      const text = b.add([stateRecord('usage/a', LIKE_A_HEADER.repeat(20))]);
      const { bytes, newer } = withNewerBatch(b, format);
      const torn = Buffer.concat([bytes.subarray(0, text.offset + text.length - 30), bytes.subarray(newer.offset)]);
      for (const [left, at] of [
        [torn, newer.offset - 30],
        [nulOut(torn, text.offset, HEADER_BYTES), newer.offset - 30],
        [flipByte(bytes, text.offset + HEADER_BYTES + 9), newer.offset],
      ] as const) {
        const { path } = onDisk(left);
        const error = await recover(path, ops).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(JournalNewerFormatError);
        expect(error).toMatchObject({ format, offset: at });
        expect(readFileSync(path)).toEqual(Buffer.from(left));
      }
    }
    // In its own place too, a number that text can spell (8,192 and up) is damage, not a newer MCPack's.
    for (const [format, kind] of [[0x1fff, 'newer_format'], [0x2000, 'format'], [0xffff, 'format']] as const) {
      const { bytes, newer } = withNewerBatch(smallJournal(1), format);
      expect((await inspect(bytes)).damage).toMatchObject({ kind, offset: newer.offset });
    }
  });

  it('whole batches that start inside what a readable header claims, because bytes are missing, are all listed; so is a newer one found there', async () => {
    const b = smallJournal(3);
    const [, , hurt, next] = b.batches as [BuiltBatch, BuiltBatch, BuiltBatch, BuiltBatch];
    const without = (bytes: Uint8Array): Uint8Array => Buffer.concat([bytes.subarray(0, hurt.offset + 100), bytes.subarray(hurt.offset + 101)]);
    const report = await inspect(without(b.bytes()));
    expect(report.damage).toMatchObject({ offset: hurt.offset, kind: 'payload_checksum' });
    expect(report.discard!.batches.map((x) => [x.offset, x.firstSeq])).toEqual([[next.offset - 1, next.firstSeq]]);
    const { bytes, newer } = withNewerBatch(smallJournal(2));
    expect((await inspect(without(bytes))).damage).toMatchObject({ kind: 'newer_format', offset: newer.offset - 1 });
  });

  it('a header that straddles two reads of the search is found at every split', async () => {
    const b = smallJournal(2);
    const last = b.batches[2]!;
    for (let split = 1; split < HEADER_BYTES; split += 1) {
      const bytes = Buffer.concat([b.bytes().subarray(0, last.offset), new Uint8Array(1024 * 1024 - split), last.bytes]);
      expect((await inspect(bytes)).discard!.batches.map((x) => x.offset)).toEqual([last.offset + 1024 * 1024 - split]);
    }
  });

  it('a healthy journal is never searched, and a 4 MiB tail full of markers takes a handful of reads', async () => {
    const b = smallJournal(1);
    const text = Array.from({ length: 250 }, (_, i) => stateRecord(`usage/${i}`, (LIKE_A_HEADER + 'MCJ1'.repeat(89)).repeat(40)));
    const last = b.add(text);
    expect(last.length).toBeGreaterThan(4_000_000);
    const whole = memory(b.bytes());
    expect(await inspectJournal('journal', whole.ops)).toMatchObject({ damage: null, tornTail: null, batches: 3 });
    // One header and one payload a batch.
    expect(whole.reads).toBe(6);
    for (const bytes of [b.bytes().subarray(0, b.size - 1), nulOut(b.bytes(), last.offset, HEADER_BYTES)]) {
      const torn = memory(bytes);
      expect((await inspectJournal('journal', torn.ops)).tornTail).toEqual({ offset: last.offset, bytes: bytes.length - last.offset });
      expect(torn.reads).toBeLessThan(20);
    }
  });
});
