/**
 * A compaction snapshot that isn't whole is damage (21B; 19-FORMAT-DRAFT §2.6,
 * §11.1; ADR-001 §4.5, §4.6): never a clean file and never a torn tail, for
 * every reader. The snapshot is flushed whole before it replaces the journal,
 * so a crash can't leave part of one.
 *
 * Small snapshots built by hand (four batches) take every cut and flip; the
 * snapshots of several MiB are the ones the store's own compaction writes.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Digest } from '../src/crypto/digest.js';
import type { Checkpoint } from '../src/evidence/sink.js';
import { catchUpFresh, catchUpLocked, closeBoth } from '../src/journal/catch-up.js';
import type { CatchUpOptions, JournalCursor } from '../src/journal/catch-up.js';
import { JournalChain, JournalChainError, prepareRecord } from '../src/journal/chain.js';
import { COMPACTION_KEY, JOURNAL_CHAIN_OPTIONS, KEPT_FILE, KEPT_FILE_UNRECORDED_LINE, readCompactionRecord, SNAPSHOT_TEMP_FILE } from '../src/journal/compaction.js';
import { createFileStateStore, JOURNAL_FILE } from '../src/journal/file-store.js';
import type { FileStateStore } from '../src/journal/file-store.js';
import { createFileOps, JournalFailedError } from '../src/journal/fileops.js';
import { decodeHeader, HEADER_BYTES } from '../src/journal/format.js';
import type { EvidenceEnvelope } from '../src/journal/format.js';
import { inspectJournal, JournalDamagedError, recover } from '../src/journal/recover.js';
import { runMcpackCli } from '../src/journal/tool.js';
import { createGateClock } from '../src/state/memory-store.js';
import { faultFs, sysError } from './support/fault-fs.js';
import type { RawOp } from './support/fault-fs.js';
import {
  append,
  callRecord,
  compactionRecord,
  cut,
  digestTag,
  flipByte,
  formatOneJournal,
  gateRecord,
  JournalBuilder,
  nulOut,
  POLICY_HASH,
  restatement,
  SETTING,
  smallJournal,
  smallSnapshot,
  stateRecord,
  T0,
  writerRecord,
} from './support/journal-builder.js';
import { journalHome, memoryLocks } from './support/journal-gate.js';
import type { JournalHome } from './support/journal-gate.js';

const ROOT = mkdtempSync(join(tmpdir(), 'mcpack-journal-snapshot-'));
const homes: JournalHome[] = [];
// Room for a runner several times slower than the machine this was written on.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
afterAll(() => {
  for (const dir of [ROOT, ...homes.map((h) => h.root)]) rmSync(dir, { recursive: true, force: true });
});

const ops = createFileOps();
const NOT_WHOLE = /the compaction snapshot the journal opens with \(seq \d+(–\d+| on; the record naming its last seq can't be read)\) isn't whole: its records after seq \d+, and the plans, holds, quotas and finished runs in them, can't be read; if there is a journal\.kept, restore it first \(docs\/journal\.md, When the compaction snapshot is damaged\)/;

let count = 0;
/** A fresh journal directory holding `bytes`. */
function dirWith(bytes: Uint8Array): { readonly dir: string; readonly path: string } {
  const dir = join(ROOT, `j${++count}`);
  mkdirSync(join(dir, 'quarantine'), { recursive: true, mode: 0o700 });
  const path = join(dir, JOURNAL_FILE);
  writeFileSync(path, bytes, { mode: 0o600 });
  return { dir, path };
}

const caught = async (run: Promise<unknown>): Promise<unknown> => run.then(() => new Error('it resolved'), (error: unknown) => error);

/** Damage for startup and for verify, in the same words, with the file and the quarantine as they were. */
async function refused(bytes: Uint8Array): Promise<JournalDamagedError> {
  const { dir, path } = dirWith(bytes);
  const report = await inspectJournal(path, ops);
  expect(report.tornTail).toBeNull();
  expect(report.damage?.description).toMatch(NOT_WHOLE);
  const error = (await caught(recover(path, ops))) as JournalDamagedError;
  expect(error).toBeInstanceOf(JournalDamagedError);
  expect([error.damage, error.message]).toEqual([report.damage, report.message]);
  expect(readFileSync(path).equals(bytes)).toBe(true);
  expect(readdirSync(join(dir, 'quarantine'))).toEqual([]);
  return error;
}

describe('a snapshot that lost its end, built by hand', () => {
  it.each([0, 1, 2, 3])('its compaction record in batch %i: every cut after the first batch, at a batch boundary or not, is damage; the whole file is clean', async (recordIn) => {
    const b = smallSnapshot(recordIn);
    const bytes = b.bytes();
    const { path } = dirWith(bytes);
    expect(await inspectJournal(path, ops)).toMatchObject({ damage: null, tornTail: null, headSeq: 107 });
    for (const batch of b.batches.slice(1)) {
      const at = await refused(cut(bytes, batch.offset));
      const range = recordIn < b.batches.indexOf(batch) ? 'seq 100–107' : "seq 100 on; the record naming its last seq can't be read";
      expect(at.damage).toEqual({
        offset: batch.offset,
        kind: 'snapshot_incomplete',
        batch: null,
        afterSeq: batch.firstSeq - 1,
        description:
          `the batch after seq ${batch.firstSeq - 1} is missing: the compaction snapshot the journal opens with (${range}) isn't whole: ` +
          `its records after seq ${batch.firstSeq - 1}, and the plans, holds, quotas and finished runs in them, can't be read; `
          + 'if there is a journal.kept, restore it first (docs/journal.md, When the compaction snapshot is damaged)',
      });
      expect(at.discard.batches).toEqual([]);
      for (const length of [1, HEADER_BYTES, HEADER_BYTES + 1, batch.length - 1]) await refused(cut(bytes, batch.offset + length));
    }
  });

  it("its last batch with a byte flipped (each of its header's, every tenth of its payload's), or replaced by NUL bytes, is damage and no torn tail", async () => {
    const b = smallSnapshot(1);
    const bytes = b.bytes();
    const last = b.batches[3]!;
    const { path } = dirWith(bytes);
    for (let at = last.offset; at < bytes.length; at += at < last.offset + HEADER_BYTES ? 1 : 10) {
      writeFileSync(path, flipByte(bytes, at));
      const report = await inspectJournal(path, ops);
      expect([at, report.tornTail, report.damage?.offset, report.damage?.afterSeq]).toEqual([at, null, last.offset, 105]);
    }
    for (const at of [0, 5, 12, 25, 41, HEADER_BYTES, last.length - 1]) await refused(flipByte(bytes, last.offset + at));
    expect((await refused(flipByte(bytes, last.offset + HEADER_BYTES))).damage.description).toMatch(/^batch seq 106–107 from writer 3 fails its checksum, and the compaction snapshot/);
    await refused(nulOut(bytes, last.offset, last.length));
    await refused(append(cut(bytes, last.offset), new Uint8Array(4096)));
  });

  it("a batch another copy wrote behind it (an earlier build started on it) is damage too, a repaired tail's gap included; a truncation an operator accepted is not", async () => {
    const parts = { cause: 'torn_tail', lastGoodSeq: 103, discardedBytes: 1, quarantineFile: 'quarantine/x.bin' };
    const short = (): JournalBuilder => {
      const b = new JournalBuilder({ writer: 3 });
      const start = { seq: 100, prev: digestTag('sha384', 'aa'), evidenceSeq: 40, evidencePrev: digestTag('sha384', 'bb') };
      b.add([restatement(), stateRecord('usage/a', 1), compactionRecord(100, 107), stateRecord('usage/b', 1)], { start });
      return b;
    };
    for (const first of [writerRecord(4), gateRecord('gap', parts)]) {
      // Chained as a build without the rule chained it; this one refuses to write it.
      const b = short();
      expect(() => b.add([first], { writer: 4 })).toThrow(JournalChainError);
      b.raw(b.chain.seal([prepareRecord(first, 'sha384')], { time: b.time, writer: 3 }).records, { writer: 4 });
      const error = await refused(b.bytes());
      expect(error.damage).toMatchObject({ kind: 'snapshot_incomplete', afterSeq: 103, batch: { firstSeq: 104, writer: 4 } });
      expect(error.damage.description).toMatch(/^batch seq 104 from writer 4 comes too early: the compaction snapshot/);
      expect(error.discard.batches).toHaveLength(1);
    }
    const b = short();
    b.add([gateRecord('gap', { ...parts, cause: 'accepted_truncation' })], { writer: 0 });
    b.add([writerRecord(4), stateRecord('usage/c', 1)], { writer: 4 });
    const { path } = dirWith(b.bytes());
    expect(await inspectJournal(path, ops)).toMatchObject({ damage: null, tornTail: null, headSeq: 106 });
  });

  it('a snapshot whose compaction record names another snapshot, an end before the record itself, or an end that is no number, never becomes whole', async () => {
    for (const record of [compactionRecord(99, 101), compactionRecord(100, 100), compactionRecord(100, '101' as unknown as number)]) {
      const b = new JournalBuilder();
      b.add([restatement(), record], { start: { seq: 100, prev: digestTag('sha384', 'aa'), evidenceSeq: 40, evidencePrev: digestTag('sha384', 'bb') } });
      expect((await refused(b.bytes())).damage.kind).toBe('snapshot_incomplete');
    }
  });

  it('no false alarm: a torn tail behind a whole snapshot, one of a single batch, a never-compacted journal and format-1 ones are read and repaired as before', async () => {
    const single = new JournalBuilder({ writer: 3 });
    single.add([restatement(), compactionRecord(100, 101)], { start: { seq: 100, prev: digestTag('sha384', 'aa'), evidenceSeq: 40, evidencePrev: digestTag('sha384', 'bb') } });
    for (const make of [() => smallSnapshot(0), () => smallSnapshot(3), () => single, () => smallJournal(2)]) {
      const b = make();
      const whole = b.bytes();
      const next = b.add([writerRecord(9), callRecord(SETTING, 'dec_next')], { writer: 9, time: T0 + 60_000 });
      for (const bytes of [whole, b.bytes(), formatOneJournal(b.batches)]) expect(await recover(dirWith(bytes).path, ops)).toMatchObject({ status: 'clean', gap: null });
      for (const torn of [cut(b.bytes(), next.offset + 10), flipByte(b.bytes(), next.offset + HEADER_BYTES), nulOut(b.bytes(), next.offset, next.length)]) {
        const { dir, path } = dirWith(torn);
        expect(await recover(path, ops)).toMatchObject({ status: 'repaired', bytes: next.offset, gap: { cause: 'torn_tail', lastGoodSeq: next.firstSeq - 1 } });
        expect(readdirSync(join(dir, 'quarantine'))).toHaveLength(1);
      }
    }
  });

  it('reading a whole snapshot reads each byte once', async () => {
    const { path } = dirWith(smallSnapshot(3).bytes());
    const fault = faultFs();
    let read = 0;
    fault.before('read', (...args) => void (read += args[3] as number));
    expect(await recover(path, createFileOps(fault.raw))).toMatchObject({ status: 'clean' });
    expect(read).toBe(statSync(path).size);
  });
});

describe('a copy that reloads the journal after a compaction', () => {
  const hooks = { onBatch: () => undefined, onReplaced: () => undefined };
  /** A cursor on a file compaction has since replaced. */
  async function behind(path: string, extra: Partial<CatchUpOptions> = {}): Promise<{ readonly cursor: JournalCursor; readonly options: CatchUpOptions }> {
    const old = dirWith(smallJournal(1).bytes()).path;
    const { dev, ino } = statSync(old);
    return {
      cursor: { fd: await ops.open(old, 'r+'), identity: { dev, ino }, offset: statSync(old).size, chain: JournalChain.empty() },
      options: { path, fileOps: ops, ...hooks, ...extra },
    };
  }

  it.each([['with a fresh read', catchUpFresh], ['under the write lock', catchUpLocked]] as const)('%s: a snapshot that isn\'t whole is damage, and nothing is repaired; a whole one is read', async (_, catchUp) => {
    const b = smallSnapshot(2);
    const last = b.batches[3]!;
    const whole = await behind(dirWith(b.bytes()).path);
    expect(await catchUp(whole.cursor, whole.options)).toEqual({ batches: 4, replaced: true, gap: null });
    await closeBoth(ops, whole.cursor);
    for (const bytes of [cut(b.bytes(), last.offset), cut(b.bytes(), last.offset + 9), flipByte(b.bytes(), last.offset + HEADER_BYTES), nulOut(b.bytes(), last.offset, last.length)]) {
      const { dir, path } = dirWith(bytes);
      const { cursor, options } = await behind(path);
      const error = await caught(catchUp(cursor, options));
      expect(error).toMatchObject({ name: 'CatchUpError', code: 'JOURNAL_DAMAGED', message: expect.stringMatching(NOT_WHOLE) });
      expect(readFileSync(path).equals(bytes)).toBe(true);
      expect(readdirSync(join(dir, 'quarantine'))).toEqual([]);
      await closeBoth(ops, cursor);
    }
  });

  it('a fresh read whose file another compaction replaces before it is opened reads the newer one whole, and raises no alarm', async () => {
    const small = smallSnapshot(0);
    const first = new JournalBuilder();
    first.add([restatement(), compactionRecord(100, 101)], { start: { seq: 100, prev: digestTag('sha384', 'aa'), evidenceSeq: 40, evidencePrev: digestTag('sha384', 'bb') } });
    const { path } = dirWith(first.bytes());
    writeFileSync(`${path}.new`, small.bytes(), { mode: 0o600 });
    expect(statSync(path).size).toBeLessThan(small.batches[3]!.offset);
    const fault = faultFs();
    let swapped = false;
    fault.before('open', () => {
      if (swapped) return;
      swapped = true;
      renameSync(`${path}.new`, path);
    });
    const { cursor, options } = await behind(path, { fileOps: createFileOps(fault.raw) });
    expect(await catchUpFresh(cursor, options)).toEqual({ batches: 4, replaced: true, gap: null });
    expect(cursor).toMatchObject({ offset: small.size, identity: { ino: statSync(path).ino } });
    await closeBoth(ops, cursor);
  });

  it.each([
    ['the second stat throws', (_: number): never => { throw sysError('EIO', 'stat'); }, /EIO/, 2],
    ['the file is replaced each time it is looked at', (n: number) => ({ dev: 1, ino: n, size: 0 }), /replaced each time catch-up opened it \(10 tries\)/, 20],
  ] as const)('%s: it gives up with an error and closes every file it opened', async (_, later, message, opened) => {
    const { path } = dirWith(smallSnapshot(0).bytes());
    const fault = faultFs();
    let opens = 0;
    let closes = 0;
    fault.before('open', () => void (opens += 1));
    fault.before('close', () => void (closes += 1));
    let looks = 0;
    const stat = () => (++looks === 1 ? { dev: 1, ino: 1_000, size: 0 } : later(looks));
    const { cursor, options } = await behind(path, { fileOps: createFileOps(fault.raw), stat });
    await expect(catchUpFresh(cursor, options)).rejects.toThrow(message);
    expect([opens, closes]).toEqual([opened, opened]);
    await ops.close(cursor.fd);
  });
});

// ── The store's own snapshots, of several MiB ────────────────────────────────

/** A store over `h` with in-process locks. */
function storeOf(h: JournalHome, extra: Partial<Parameters<typeof createFileStateStore>[0]> = {}): FileStateStore {
  return createFileStateStore({
    durableWaitTimeoutMs: 30_000,
    dir: h.dir,
    fileOps: ops,
    locks: memoryLocks(),
    clock: createGateClock({ wall: () => h.clock.t }),
    setting: { alg: 'sha384', contentKeyId: 'k1', principalKeyId: 'p1' },
    identity: { generation: 1, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode: 'enforce' },
    policyHash: POLICY_HASH,
    idleFlushMs: 1,
    log: (line) => h.logs.push(line),
    ...extra,
  });
}

async function home(): Promise<JournalHome> {
  const h = await journalHome('mcpack-js-');
  homes.push(h);
  return h;
}

const pathOf = (h: JournalHome): string => join(h.dir, JOURNAL_FILE);
const keptOf = (h: JournalHome): string => join(h.dir, KEPT_FILE);
const compactNow = (store: FileStateStore) => store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} });
const sinkCaughtUp = async (store: FileStateStore): Promise<void> => {
  expect(await store.commit({ put: { 'mcpack/sink': { v: 0, evidenceSeq: 1_000_000, seq: 1_000_000 } } })).toEqual({ ok: true });
};

/** About 9 MiB of live state under `prefix`, so a snapshot takes three batches. */
const KEYS = 880;
async function fill(store: FileStateStore, prefix: string): Promise<void> {
  const pad = 'x'.repeat(10_000);
  for (let i = 0; i < KEYS; i += 80) {
    const put = Object.fromEntries(Array.from({ length: 80 }, (_, n) => [`${prefix}/${String(i + n).padStart(4, '0')}`, { v: 0, pad }]));
    expect(await store.commit({ put })).toEqual({ ok: true });
  }
}

const stateKeys = async (store: FileStateStore, prefix: string): Promise<string[]> => {
  const keys: string[] = [];
  for await (const [key] of store.scan(prefix)) keys.push(key);
  return keys;
};

/** Each batch's offset and length. */
function batchesOf(bytes: Uint8Array): { readonly offset: number; readonly length: number; readonly firstSeq: number }[] {
  const found = [];
  for (let offset = 0; offset < bytes.length; ) {
    const decoded = decodeHeader(bytes.subarray(offset, offset + HEADER_BYTES));
    if (!decoded.ok) throw new Error(`no batch at ${offset}`);
    const length = HEADER_BYTES + decoded.header.payloadBytes;
    found.push({ offset, length, firstSeq: decoded.header.firstSeq });
    offset += length;
  }
  return found;
}

async function cli(...argv: string[]): Promise<{ readonly code: number; readonly out: string }> {
  let out = '';
  const io = { stdout: { write: (text: string) => (out += text) }, stderr: { write: (text: string) => (out += text) } };
  return { code: await runMcpackCli(argv, io), out };
}

/** The accept-truncation command the startup refusal prints, without `mcpack`. */
async function printedBy(h: JournalHome): Promise<string[]> {
  const refusal = (await caught(storeOf(h).open())) as Error;
  return refusal.message.split('\n').at(-1)!.trim().replace('mcpack ', '').split(' ');
}

describe("the store's own snapshot, damaged on disk", () => {
  /** A compacted journal whose compaction record is in the snapshot's first batch (`zz/…` keys) or its last (`aa/…`), its kept file still waiting. */
  const made = new Map<string, { readonly h: JournalHome; readonly bytes: Buffer }>();
  beforeAll(async () => {
    for (const prefix of ['aa', 'zz']) {
      const h = await home();
      const store = storeOf(h);
      await store.open();
      await fill(store, prefix);
      expect(await compactNow(store)).toMatchObject({ done: true, keptFile: true });
      const bytes = readFileSync(pathOf(h));
      await store.close();
      made.set(prefix, { h, bytes });
    }
  });

  type Batches = ReturnType<typeof batchesOf>;
  const DAMAGE: readonly (readonly [string, (bytes: Uint8Array, batches: Batches) => Uint8Array])[] = [
    ['cut after its first batch', (bytes, b) => cut(bytes, b[1]!.offset)],
    ['cut before its last batch', (bytes, b) => cut(bytes, b.at(-1)!.offset)],
    ['cut inside its last batch', (bytes, b) => cut(bytes, b.at(-1)!.offset + 5_000)],
    ["one bit of its last batch's header flipped", (bytes, b) => Uint8Array.from(bytes, (byte, i) => (i === b.at(-1)!.offset + 13 ? byte ^ 1 : byte))],
    ["one bit of its last batch's payload flipped", (bytes, b) => Uint8Array.from(bytes, (byte, i) => (i === b.at(-1)!.offset + 9_000 ? byte ^ 1 : byte))],
    ['its last batch NUL bytes', (bytes, b) => nulOut(bytes, b.at(-1)!.offset, b.at(-1)!.length)],
  ];

  it.each(DAMAGE.flatMap(([name, damage]) => ['aa', 'zz'].map((prefix) => [name, prefix, damage] as const)))(
    '%s (%s/… keys): startup, verify, clock-reset and restore refuse it and change nothing; the truncation accepted as printed ends it for good',
    async (_, prefix, damage) => {
      const { h: from, bytes: whole } = made.get(prefix)!;
      const batches = batchesOf(whole);
      expect(batches.length).toBeGreaterThanOrEqual(3);
      const bytes = damage(whole, batches);
      const h = await home();
      writeFileSync(pathOf(h), bytes, { mode: 0o600 });
      copyFileSync(keptOf(from), keptOf(h));
      const untouched = (): void => {
        expect(readFileSync(pathOf(h)).equals(bytes)).toBe(true);
        expect(readFileSync(keptOf(h)).equals(readFileSync(keptOf(from)))).toBe(true);
        expect(existsSync(join(h.dir, 'quarantine')) ? readdirSync(join(h.dir, 'quarantine')) : []).toEqual([]);
      };

      // Startup, twice: the §11.1 refusal, with the cause.
      const refusal = (await caught(storeOf(h).open())) as JournalDamagedError;
      expect(refusal).toBeInstanceOf(JournalDamagedError);
      expect(refusal.message).toMatch(/^MCPack: the journal is damaged and the gate won't start\.\n  Damage: journal, byte offset \d+: /);
      expect(refusal.damage.description).toMatch(NOT_WHOLE);
      expect(((await caught(storeOf(h).open())) as Error).message).toBe(refusal.message);
      untouched();

      // The operator commands.
      const verify = await cli('journal', 'verify', h.dir);
      expect([verify.code, verify.out]).toEqual([3, expect.stringContaining(`damage: journal, byte offset ${refusal.damage.offset}: ${refusal.damage.description}.`)]);
      expect(await cli('journal', 'clock-reset', h.dir, '--yes')).toMatchObject({ code: 3, out: expect.stringContaining('the journal is damaged at byte offset') });
      untouched();
      const target = await home();
      const good = smallJournal(1).writeTo(pathOf(target));
      expect(await cli('journal', 'restore', target.dir, '--from', h.dir, '--yes')).toMatchObject({ code: 3, out: expect.stringMatching(NOT_WHOLE) });
      expect(readFileSync(pathOf(target)).equals(good)).toBe(true);

      // Option 2, as printed; then every later start works, and so does the next compaction.
      const accepted = await cli(...(await printedBy(h)), '--yes');
      expect([accepted.code, accepted.out]).toEqual([0, expect.stringMatching(/Also given up: the compaction snapshot/)]);
      expect(await cli('journal', 'verify', h.dir)).toMatchObject({ code: 0, out: expect.stringContaining('damage: none') });
      let store = storeOf(h);
      await store.open();
      // What was whole is there; the snapshot ends where the truncation does, so what follows it counts for compaction.
      const keys = await stateKeys(store, `${prefix}/`);
      expect(keys.length).toBeGreaterThan(200);
      expect(keys.length).toBeLessThan(KEYS);
      // A compaction record cut with the snapshot's end is written again from the kept file (journal-kept.test.ts).
      const recorded = prefix === 'zz';
      expect(h.logs).toEqual(recorded ? [] : [KEPT_FILE_UNRECORDED_LINE]);
      const named = readCompactionRecord((await store.get(COMPACTION_KEY))?.value)!;
      expect(named.kept).toMatchObject({ restatementSeq: named.restatementSeq });
      expect(store.compactionStatus()).toMatchObject({
        snapshotBytes: recorded ? refusal.damage.offset : 0,
        recordsSinceSnapshot: recorded ? 2 : expect.any(Number),
      });
      await store.close();
      store = storeOf(h);
      await store.open();
      // The kept file settled, as the duty settles it: the snapshot's record again, still naming the end it lost.
      expect(await store.commit({ put: { [COMPACTION_KEY]: { ...named, kept: null } } })).toEqual({ ok: true });
      await sinkCaughtUp(store);
      expect(await compactNow(store)).toMatchObject({ done: true });
      await store.close();
      store = storeOf(h);
      await store.open();
      expect(await stateKeys(store, `${prefix}/`)).toEqual(keys);
      await store.close();
      expect((await cli('journal', 'verify', h.dir)).code).toBe(0);
    },
  );

  it('the kept file, still there after the refusals, restores the whole state from before the compaction, as docs/journal.md says', async () => {
    const { h: from, bytes } = made.get('aa')!;
    const h = await home();
    writeFileSync(pathOf(h), cut(bytes, batchesOf(bytes)[1]!.offset), { mode: 0o600 });
    copyFileSync(keptOf(from), keptOf(h));
    await expect(storeOf(h).open()).rejects.toThrow(JournalDamagedError);
    const recovery = join(h.root, 'recovery');
    mkdirSync(recovery, { mode: 0o700 });
    copyFileSync(keptOf(h), join(recovery, JOURNAL_FILE));
    expect((await cli('journal', 'verify', recovery)).code).toBe(0);
    expect(await cli('journal', 'restore', h.dir, '--from', recovery, '--yes')).toMatchObject({ code: 0 });
    const store = storeOf(h);
    await store.open();
    expect(await stateKeys(store, 'aa/')).toHaveLength(KEYS);
    await store.close();
  });

  it('a checkpoint store still behind the snapshot refuses the start after an accepted truncation; the kept file restored starts', async () => {
    const { h: from, bytes } = made.get('zz')!;
    let head: { readonly seq: number; readonly hash: Digest } | undefined;
    await inspectJournal(keptOf(from), ops, { onBatch: ({ records }) => void (head ??= (records[0] as EvidenceEnvelope).record) });
    const setting = { alg: 'sha384', contentKeyId: 'k1', principalKeyId: 'p1' } as const;
    const latest: Checkpoint = { v: 0, deployment: 'd', seq: 1, head: head!.hash, evidenceSeq: 1, evidenceHead: head!.hash, policyHash: POLICY_HASH, setting, ts: T0, prev: null };
    const startupCheck = { latest, observe: () => undefined, verify: () => undefined };
    const h = await home();
    copyFileSync(keptOf(from), keptOf(h));
    writeFileSync(pathOf(h), bytes, { mode: 0o600 });
    const whole = storeOf(h, { startupCheck });
    await whole.open();
    await whole.close();
    writeFileSync(pathOf(h), cut(bytes, batchesOf(bytes)[1]!.offset), { mode: 0o600 });
    expect((await cli(...(await printedBy(h)), '--yes')).code).toBe(0);
    await expect(storeOf(h, { startupCheck }).open()).rejects.toThrow(/its journal\.kept file doesn't reproduce the snapshot's records/);
    expect(existsSync(keptOf(h))).toBe(true);
    copyFileSync(keptOf(h), pathOf(h));
    const store = storeOf(h, { startupCheck });
    await store.open();
    expect(await stateKeys(store, 'zz/')).toHaveLength(KEYS);
    await store.close();
  });

  it('an interrupted accept-truncation is refused again; once it is run to its end the journal starts', async () => {
    const { bytes } = made.get('zz')!;
    const h = await home();
    writeFileSync(pathOf(h), cut(bytes, batchesOf(bytes)[1]!.offset), { mode: 0o600 });
    // A crash after 100 bytes of the gap record's batch.
    const fault = faultFs();
    const printed = await printedBy(h);
    let out = '';
    const io = { stdout: { write: (text: string) => (out += text) }, stderr: { write: (text: string) => (out += text) } };
    fault.shortWrite(100).fail('write', 'EIO');
    expect(await runMcpackCli([...printed, '--yes'], { ...io, fileOps: createFileOps(fault.raw) })).toBe(4);
    expect(statSync(pathOf(h)).size).toBe(batchesOf(bytes)[1]!.offset + 100);
    expect(out).toContain('Also given up');
    const again = await printedBy(h);
    expect(again).not.toEqual(printed);
    expect((await cli(...again, '--yes')).code).toBe(0);
    let store = storeOf(h);
    await store.open();
    await store.close();

    // A crash after the gap record, before the cut: the rest of the damaged batch is behind it, a torn tail now.
    const last = batchesOf(bytes).at(-1)!;
    writeFileSync(pathOf(h), flipByte(bytes, last.offset + 9_000), { mode: 0o600 });
    const late = faultFs().fail('ftruncate', 'EIO');
    expect(await runMcpackCli([...(await printedBy(h)), '--yes'], { ...io, fileOps: createFileOps(late.raw) })).toBe(4);
    expect(statSync(pathOf(h)).size).toBe(bytes.length);
    store = storeOf(h);
    expect(await store.open()).toMatchObject({ quarantineFile: expect.stringContaining('quarantine/torn-') });
    await store.close();
    const gaps: unknown[] = [];
    await inspectJournal(pathOf(h), ops, {
      onBatch: ({ records }) => void gaps.push(...records.flatMap((r) => (r.kind === 'evidence' && r.record.phase === 'gap' ? [(r.record as unknown as { cause: string }).cause] : []))),
    });
    expect(gaps).toEqual(['accepted_truncation', 'torn_tail']);
  });

  it('another copy: reading afresh, it stops writing the journal and says why; the kept file stays', async () => {
    const h = await home();
    const locks = memoryLocks();
    const [a, b] = [storeOf(h, { locks }), storeOf(h, { locks })];
    await a.open();
    await b.open();
    await fill(a, 'zz');
    expect(await compactNow(a)).toMatchObject({ done: true, keptFile: true });
    const bytes = readFileSync(pathOf(h));
    writeFileSync(pathOf(h), cut(bytes, batchesOf(bytes)[2]!.offset));
    const error = (await caught(b.commit({ put: { late: 1 } }))) as JournalFailedError;
    expect(error).toBeInstanceOf(JournalFailedError);
    expect(error.failure.code).toBe('JOURNAL_DAMAGED');
    expect(h.logs.at(-1)).toMatch(NOT_WHOLE);
    expect(existsSync(keptOf(h))).toBe(true);
    await b.close();
    await a.close();
  });
});

describe('no false alarm around a compaction of several batches', () => {
  it.each([['write', 1], ['write', 2], ['write', 3], ['fsync', 1], ['link', 1], ['rename', 1]] as const)('stopped at its %s number %i: the next start has every key and compacts', async (op: RawOp, nth) => {
    const h = await home();
    const fault = faultFs();
    let left = 0;
    fault.before(op, () => {
      if (left > 0 && (left -= 1) === 0) throw sysError('EIO', op);
    });
    const store = storeOf(h, { fileOps: createFileOps(fault.raw) });
    await store.open();
    await fill(store, 'aa');
    await sinkCaughtUp(store);
    left = nth;
    await expect(compactNow(store)).rejects.toThrow('EIO');
    expect(left).toBe(0);
    await store.close().catch(() => undefined);
    const again = storeOf(h);
    await again.open();
    expect(existsSync(join(h.dir, SNAPSHOT_TEMP_FILE))).toBe(false);
    expect(await stateKeys(again, 'aa/')).toHaveLength(KEYS);
    expect(await compactNow(again)).toMatchObject({ done: true });
    await again.close();
    expect((await cli('journal', 'verify', h.dir)).code).toBe(0);
  });

  it('journal verify beside compactions, and a second copy following them, find no damage', async () => {
    const h = await home();
    const locks = memoryLocks();
    const [a, b] = [storeOf(h, { locks }), storeOf(h, { locks })];
    await a.open();
    await b.open();
    await fill(a, 'aa');
    await sinkCaughtUp(a);
    for (let round = 0; round < 4; round += 1) {
      expect(await a.commit({ put: { round } })).toEqual({ ok: true });
      let compacting = true;
      const compacted = compactNow(a).finally(() => (compacting = false));
      do {
        const run = await cli('journal', 'verify', h.dir);
        // 4: replaced by the compaction during each read, which is no damage either.
        expect([0, 4], run.out).toContain(run.code);
        await b.catchUp();
      } while (compacting);
      expect(await compacted).toMatchObject({ done: true });
      expect((await b.get<number>('round', { fresh: true }))?.value).toBe(round);
    }
    expect(b.journalMetrics().state).toBe('ok');
    expect(h.logs).toEqual([]);
    await b.close();
    await a.close();
    // The chain options every store reads with agree with verify's.
    expect(await inspectJournal(pathOf(h), ops, { chainOptions: JOURNAL_CHAIN_OPTIONS })).toMatchObject({ damage: null, tornTail: null });
  });
});
