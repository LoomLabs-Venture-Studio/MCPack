/**
 * `journal.kept` is never deleted on a guess (ADR-001 §4.6 step 4; `keptFileStanding` in `src/journal/compaction.ts`):
 * an empty or missing journal beside it refuses the start, an accepted truncation that cut the compaction record leaves
 * it waiting for the sink, and one that isn't this journal's stays until a compaction gives it another name.
 */
import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { EvidenceBuffer } from '../src/evidence/buffer.js';
import { createEvidenceDrain, readPosition } from '../src/evidence/drain.js';
import type { EvidenceSink } from '../src/evidence/sink.js';
import {
  COMPACTION_KEY,
  createCompactionDuty,
  journalLostMessage,
  KEPT_FILE,
  KEPT_FILE_UNKNOWN_LINE,
  KEPT_FILE_UNRECORDED_LINE,
  keptFileSetAsideLine,
  readCompactionRecord,
  SNAPSHOT_TEMP_FILE,
} from '../src/journal/compaction.js';
import type { DutyHandle } from '../src/journal/duties.js';
import { createFileStateStore, JOURNAL_FILE } from '../src/journal/file-store.js';
import type { FileStateStore } from '../src/journal/file-store.js';
import { createFileOps, nodeRawFs } from '../src/journal/fileops.js';
import type { RawFs } from '../src/journal/fileops.js';
import { decodeHeader, HEADER_BYTES } from '../src/journal/format.js';
import { JournalDamagedError } from '../src/journal/recover.js';
import { runMcpackCli } from '../src/journal/tool.js';
import { createGateClock } from '../src/state/memory-store.js';
import { buildClockEvidence, evidenceKey } from '../src/state/records.js';
import type { EvidenceRecord } from '../src/state/store.js';
import { faultFs, sysError } from './support/fault-fs.js';
import { withHeader } from './support/journal-builder.js';
import { journalHome, memoryLocks, T0 } from './support/journal-gate.js';
import type { JournalHome } from './support/journal-gate.js';

// Room for a runner several times slower than the machine this was written on.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
const homes: JournalHome[] = [];
afterAll(() => {
  for (const h of homes) rmSync(h.root, { recursive: true, force: true });
});

async function home(): Promise<JournalHome> {
  const h = await journalHome('mcpack-jk-');
  homes.push(h);
  return h;
}

const POLICY = `sha384:${'4b'.repeat(48)}` as const;

function storeOf(h: JournalHome, extra: Partial<Parameters<typeof createFileStateStore>[0]> = {}): FileStateStore {
  return createFileStateStore({
    dir: h.dir,
    fileOps: createFileOps(),
    locks: memoryLocks(),
    clock: createGateClock({ wall: () => h.clock.t }),
    setting: { alg: 'sha384', contentKeyId: 'k1', principalKeyId: 'p1' },
    identity: { generation: 1, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode: 'enforce' },
    policyHash: POLICY,
    idleFlushMs: 1,
    log: (line) => h.logs.push(line),
    ...extra,
  });
}

const opened = async (h: JournalHome, extra?: Parameters<typeof storeOf>[1]): Promise<FileStateStore> => {
  const store = storeOf(h, extra);
  await store.open();
  return store;
};
const pathOf = (h: JournalHome): string => join(h.dir, JOURNAL_FILE);
const keptOf = (h: JournalHome): string => join(h.dir, KEPT_FILE);
const put = async (store: FileStateStore, values: Record<string, unknown>): Promise<void> => {
  expect(await store.commit({ put: values })).toEqual({ ok: true });
};
const compactNow = (store: FileStateStore) => store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} });
const recordOf = async (store: FileStateStore) => readCompactionRecord((await store.get(COMPACTION_KEY))?.value);
/** Files a compaction gave another name. */
const setAside = (h: JournalHome): string[] => readdirSync(h.dir).filter((name) => name.startsWith(`${KEPT_FILE}-`));

let made = 0;
/** One evidence record; resolves with its decision ID. */
async function evidence(store: FileStateStore): Promise<string> {
  const stepMs = 6_000 + (made += 1);
  const record = buildClockEvidence({ clock: { event: 'raised', wall: T0, highWater: T0 + stepMs, stepMs }, policyHash: POLICY });
  await put(store, { [evidenceKey(record)]: record });
  return record.decisionId;
}

/** The gate's own drain over `store`, run until the sink has everything; resolves with what the sink got. */
async function drained(store: FileStateStore): Promise<{ readonly seqs: number[]; readonly ids: string[] }> {
  const got: EvidenceRecord[] = [];
  const sink = {
    name: 'collecting',
    destination: 'test:kept',
    write: async (batch: readonly EvidenceRecord[]) => {
      got.push(...batch);
      return { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq };
    },
    close: async () => undefined,
  } as EvidenceSink;
  const buffer = new EvidenceBuffer({ limitBytes: 1e9 });
  const drain = createEvidenceDrain({ store, sink, buffer, sinkTimeoutMs: 30_000, gateNow: () => T0, delayMs: 1, pollMs: 20, sendIntervalMs: 0 });
  const position = readPosition(await store.get('mcpack/sink'));
  await buffer.start({ freeBytes: async () => 1e12, ackedEvidenceSeq: position.evidenceSeq });
  await drain.start(position);
  await vi.waitFor(() => expect(drain.status().position.evidenceSeq).toBe(buffer.headEvidenceSeq), { timeout: 60_000 });
  await drain.stop();
  return { seqs: got.map((r) => r.evidenceSeq), ids: got.map((r) => r.decisionId) };
}

/** The compaction duty's next look, without its timer. */
async function look(store: FileStateStore, h: JournalHome): Promise<void> {
  const duty = createCompactionDuty({ store, deployment: 'd', subscribers: () => [], gateNow: () => store.clock.now(), policyHash: POLICY, timers: false, log: (line) => h.logs.push(line) });
  duty.start({ fence: () => ({}) } as unknown as DutyHandle);
  await duty.tick();
  await duty.stop('shutdown' as never);
}

async function cli(...argv: string[]): Promise<{ readonly code: number; readonly out: string; readonly err: string }> {
  let out = '';
  let err = '';
  // The homes' time: what these commands write moves the gate's clock.
  const code = await runMcpackCli(argv, { stdout: { write: (text: string) => (out += text) }, stderr: { write: (text: string) => (err += text) }, now: () => T0 });
  return { code, out, err };
}

/** `mcpack journal restore` from a copy of `file`, as docs/journal.md says. */
async function restoreFrom(h: JournalHome, file: string): Promise<{ readonly code: number; readonly out: string }> {
  const recovery = join(h.root, `recovery-${(made += 1)}`);
  mkdirSync(recovery, { mode: 0o700 });
  copyFileSync(file, join(recovery, JOURNAL_FILE));
  return cli('journal', 'restore', h.dir, '--from', recovery, '--yes');
}

function batchesOf(bytes: Uint8Array): Uint8Array[] {
  const found = [];
  for (let at = 0; at < bytes.length; ) {
    const decoded = decodeHeader(bytes.subarray(at, at + HEADER_BYTES));
    if (!decoded.ok) throw new Error(`no batch at ${at}`);
    const length = HEADER_BYTES + decoded.header.payloadBytes;
    found.push(bytes.subarray(at, at + length));
    at += length;
  }
  return found;
}

/** About 5 MiB of state whose keys come before `mcpack/`, so a snapshot's compaction record is in its second batch. */
async function fill(store: FileStateStore): Promise<void> {
  const pad = 'x'.repeat(12_000);
  for (let i = 0; i < 420; i += 60) await put(store, Object.fromEntries(Array.from({ length: 60 }, (_, n) => [`hold-request/${i + n}`, { pad }])));
}

/** The snapshot loses all but its first batch, and the operator accepts it with the command the refusal prints. */
async function loseRecord(h: JournalHome): Promise<void> {
  truncateSync(pathOf(h), batchesOf(readFileSync(pathOf(h)))[0]!.length);
  const refusal = (await storeOf(h).open().then(() => new Error('it started'), (error: unknown) => error)) as Error;
  expect(refusal).toBeInstanceOf(JournalDamagedError);
  const accept = refusal.message.split('\n').at(-1)!.trim().replace('mcpack ', '').split(' ');
  expect((await cli(...accept, '--yes')).code).toBe(0);
}

describe('an empty or missing journal beside journal.kept', () => {
  /** A compacted journal with evidence unsent, then lost. */
  async function lost(how: 'empty' | 'missing'): Promise<{ readonly h: JournalHome; readonly kept: Buffer; readonly ids: string[] }> {
    const h = await home();
    const store = await opened(h);
    await put(store, { 'plan/a': { spent: 3 } });
    const ids = [await evidence(store), await evidence(store)];
    expect(await compactNow(store)).toMatchObject({ done: true, keptFile: true });
    await store.close();
    if (how === 'empty') truncateSync(pathOf(h), 0);
    else rmSync(pathOf(h));
    return { h, kept: readFileSync(keptOf(h)), ids };
  }

  it.each(['empty', 'missing'] as const)('%s: every start refuses and changes nothing, and the commands agree; the kept file restored starts with its state and its unsent evidence', async (how) => {
    const { h, kept, ids } = await lost(how);
    writeFileSync(join(h.dir, SNAPSHOT_TEMP_FILE), 'half a snapshot');
    const message = journalLostMessage(how === 'missing');
    const files = readdirSync(h.dir).sort();
    const untouched = (): void => {
      expect(readdirSync(h.dir).sort()).toEqual(files);
      expect(readFileSync(keptOf(h)).equals(kept)).toBe(true);
      if (how === 'empty') expect(statSync(pathOf(h)).size).toBe(0);
    };
    for (let i = 0; i < 2; i += 1) {
      await expect(storeOf(h).open()).rejects.toThrow(message);
      untouched();
    }
    expect(await cli('journal', 'verify', h.dir)).toEqual({ code: 3, out: how === 'empty' ? 'journal: empty\n' : '', err: `${message}\n` });
    const json = await cli('journal', 'verify', h.dir, '--json');
    expect(json.code).toBe(3);
    if (how === 'empty') expect(JSON.parse(json.out)).toMatchObject({ records: 0, damage: { offset: 0, kind: 'journal_lost', batch: null, afterSeq: 0, description: message } });
    const digest = `sha384:${'0'.repeat(96)}`;
    expect((await cli('journal', 'accept-truncation', h.dir, '--after-seq', '1', '--discard-digest', digest, '--yes')).code).toBe(how === 'empty' ? 1 : 4);
    expect((await cli('journal', 'clock-reset', h.dir, '--yes')).code).toBe(how === 'empty' ? 1 : 4);
    untouched();

    const restored = await restoreFrom(h, keptOf(h));
    expect(restored).toMatchObject({ code: 0, out: expect.stringContaining('journal.kept was left as it is') });
    expect(restored.out).toContain(how === 'empty' ? 'The journal now: empty.' : 'The journal now: none.');
    const store = await opened(h);
    // The journal holds all of it now, so the copy goes, without a word.
    expect(existsSync(keptOf(h))).toBe(false);
    expect(h.logs).toEqual([]);
    expect((await store.get('plan/a'))?.value).toEqual({ spent: 3 });
    expect((await drained(store)).ids).toEqual(expect.arrayContaining(ids));
    await store.close();
  });

  it('one file under both names (a crash inside a compaction), cut to 0 bytes since: refused too', async () => {
    const { h } = await lost('missing');
    linkSync(keptOf(h), pathOf(h));
    truncateSync(pathOf(h), 0);
    await expect(storeOf(h).open()).rejects.toThrow(journalLostMessage(false));
    expect(existsSync(keptOf(h))).toBe(true);
  });

  it('no false alarm: a first start in an empty folder, one whose first start crashed before its first batch, and verify there', async () => {
    const h = await home();
    expect(await cli('journal', 'verify', h.dir)).toMatchObject({ code: 4, err: `mcpack: there is no journal at ${pathOf(h)}\n` });
    writeFileSync(pathOf(h), '', { mode: 0o600 });
    expect(await cli('journal', 'verify', h.dir)).toEqual({ code: 0, out: 'journal: empty\ndamage: none\n', err: '' });
    const store = await opened(h);
    await store.close();
    rmSync(pathOf(h));
    const again = await opened(h);
    expect(again.headSeq).toBeGreaterThan(0);
    await again.close();
    expect(h.logs).toEqual([]);
  });

  it('the refusal [DOCUMENTED]', () => {
    expect(journalLostMessage(false)).toBe(
      "MCPack: the journal is empty, but its journal.kept (the journal from before the last compaction) is there, so this isn't a first start and the gate " +
        "won't start: a new history would forget every plan, hold and quota, and the evidence in journal.kept may not have been sent. Nothing was changed. " +
        'Stop every copy, then restore journal.kept or a backup, or, if the loss is accepted, move the journal directory away to start a new history. ' +
        'See docs/journal.md (When the journal is empty or missing).',
    );
    expect(journalLostMessage(true)).toMatch(/^MCPack: the journal is missing, but its journal\.kept /);
  });
});

describe('an accepted truncation that cut the compaction record', () => {
  it.each([
    ['of the first compaction', false],
    ['of a later one, so it opens with a snapshot itself', true],
  ])('the kept file %s stays, with one line; what the sink had not acknowledged is sent from it; then it goes, and compactions run again', async (_, later) => {
    const h = await home();
    let store = await opened(h);
    const first = await evidence(store);
    if (later) {
      await drained(store);
      expect(await compactNow(store)).toMatchObject({ done: true });
      await look(store, h);
      await drained(store);
      await look(store, h);
      expect(existsSync(keptOf(h))).toBe(false);
    }
    await fill(store);
    const sent = later ? readPosition(await store.get('mcpack/sink')).evidenceSeq : 0;
    const unsent = await evidence(store);
    expect(await compactNow(store)).toMatchObject({ done: true, keptFile: true });
    await store.close();
    const kept = readFileSync(keptOf(h));
    await loseRecord(h);

    store = await opened(h);
    expect(h.logs).toEqual([KEPT_FILE_UNRECORDED_LINE]);
    await store.close();
    // A later start says nothing more; no compaction runs over the file, and no settle takes it before the sink has all of it.
    store = await opened(h);
    expect(await compactNow(store)).toEqual({ done: false, reason: 'kept_waiting' });
    await look(store, h);
    expect(h.logs).toEqual([KEPT_FILE_UNRECORDED_LINE]);
    expect(readFileSync(keptOf(h)).equals(kept)).toBe(true);
    expect(store.journalMetrics().keptFile).toBe(true);

    const { seqs, ids } = await drained(store);
    expect(seqs[0]).toBe(sent + 1);
    expect(seqs).toEqual(seqs.map((_seq, i) => sent + 1 + i));
    expect(ids).toContain(unsent);
    expect(ids.includes(first)).toBe(!later);
    await look(store, h);
    expect(existsSync(keptOf(h))).toBe(false);
    await put(store, { k: 1 });
    expect(await compactNow(store)).toMatchObject({ done: true });
    await store.close();
    store = await opened(h);
    expect(h.logs).toEqual([KEPT_FILE_UNRECORDED_LINE]);
    await store.close();
    expect((await cli('journal', 'verify', h.dir)).code).toBe(0);
  });

  it('a kept file whose reading fails halfway through startup is left alone and named; the start goes on', async () => {
    const h = await home();
    const first = await opened(h);
    await evidence(first);
    await fill(first);
    expect(await compactNow(first)).toMatchObject({ done: true, keptFile: true });
    await first.close();
    await loseRecord(h);
    const kept = readFileSync(keptOf(h));
    // Its last record is read through the first descriptor; the second, for the whole file, fails.
    const fault = faultFs();
    let opens = 0;
    fault.before('open', (path) => {
      if (path === keptOf(h) && (opens += 1) === 2) throw sysError('EIO', 'open');
    });
    await (await opened(h, { fileOps: createFileOps(fault.raw) })).close();
    expect(h.logs).toEqual([KEPT_FILE_UNKNOWN_LINE]);
    expect(readFileSync(keptOf(h)).equals(kept)).toBe(true);
  });

  it('a kept file that is damaged inside is not sent from: it stays, is named at each start, and the next compaction renames it; without one the gate starts too', async () => {
    const h = await home();
    let store = await opened(h);
    await evidence(store);
    await fill(store);
    expect(await compactNow(store)).toMatchObject({ done: true, keptFile: true });
    await store.close();
    await loseRecord(h);
    const cut = readFileSync(pathOf(h));
    const damaged = readFileSync(keptOf(h));
    damaged[batchesOf(damaged)[0]!.length + HEADER_BYTES + 9]! ^= 1;
    writeFileSync(keptOf(h), damaged);

    store = await opened(h);
    expect(h.logs).toEqual([KEPT_FILE_UNKNOWN_LINE]);
    // The drain goes on from the oldest evidence the journal holds: the snapshot's first record.
    const { seq, evidenceSeq } = readPosition(await store.get('mcpack/sink'));
    expect((await store.readAfter(seq, { limit: 1 }))[0]).toMatchObject({ kind: 'evidence', record: { reason: 'restatement', evidenceSeq: evidenceSeq + 1 } });
    expect((await drained(store)).seqs[0]).toBe(evidenceSeq + 1);
    expect(await compactNow(store)).toMatchObject({ done: true });
    const [name] = setAside(h);
    expect(h.logs).toEqual([KEPT_FILE_UNKNOWN_LINE, keptFileSetAsideLine(name!)]);
    expect(readFileSync(join(h.dir, name!)).equals(damaged)).toBe(true);
    await store.close();

    writeFileSync(pathOf(h), cut);
    rmSync(keptOf(h), { force: true });
    h.logs.length = 0;
    store = await opened(h);
    expect((await drained(store)).seqs[0]).toBe(evidenceSeq + 1);
    expect(h.logs).toEqual([]);
    await store.close();
  });
});

describe("a kept file that isn't this journal's", () => {
  /** A backup, then a compaction with evidence the sink hasn't got, then the backup restored beside that kept file. */
  async function restoredOlder(options: { readonly waiting: boolean }): Promise<{ readonly h: JournalHome; readonly kept: Buffer; readonly unsent: string }> {
    const h = await home();
    let store = await opened(h);
    await evidence(store);
    if (options.waiting) expect(await compactNow(store)).toMatchObject({ done: true, keptFile: true });
    await store.close();
    const backup = join(h.root, 'backup-journal');
    copyFileSync(pathOf(h), backup);
    store = await opened(h);
    if (options.waiting) {
      await drained(store);
      await look(store, h);
      expect(existsSync(keptOf(h))).toBe(false);
    }
    const unsent = await evidence(store);
    expect(await compactNow(store)).toMatchObject({ done: true, keptFile: true });
    await store.close();
    const kept = readFileSync(keptOf(h));
    expect(await restoreFrom(h, backup)).toMatchObject({ code: 0, out: expect.stringContaining('journal.kept was left as it is') });
    expect(h.logs).toEqual([]);
    return { h, kept, unsent };
  }

  it('after an older backup is restored it stays, named at each start; the next compaction renames it, over no other file, and MCPack never touches it again', async () => {
    const { h, kept, unsent } = await restoredOlder({ waiting: false });
    // The journal goes on past the kept file's last seq, with other records there.
    const first = await opened(h);
    for (let i = 0; i < 10; i += 1) await put(first, { i });
    await first.close();
    const store = await opened(h, { wallNow: () => 1_700_000_000_000 });
    expect(h.logs).toEqual([KEPT_FILE_UNKNOWN_LINE, KEPT_FILE_UNKNOWN_LINE]);
    expect(readFileSync(keptOf(h)).equals(kept)).toBe(true);
    writeFileSync(join(h.dir, `${KEPT_FILE}-1700000000000`), 'another one');
    await drained(store);
    expect(await compactNow(store)).toMatchObject({ done: true });
    const name = `${KEPT_FILE}-1700000000001`;
    expect(h.logs.slice(2)).toEqual([keptFileSetAsideLine(name)]);
    expect(readFileSync(join(h.dir, `${KEPT_FILE}-1700000000000`), 'utf8')).toBe('another one');
    await look(store, h);
    await put(store, { k: 1 });
    await drained(store);
    await look(store, h);
    expect(await compactNow(store)).toMatchObject({ done: true });
    await store.close();
    await (await opened(h)).close();
    expect(h.logs).toHaveLength(3);
    const aside = readFileSync(join(h.dir, name));
    expect(aside.equals(kept)).toBe(true);
    expect(aside.toString('latin1')).toContain(unsent);
  });

  it("beside a journal whose own record waits for another file: the settle clears the record and leaves the file", async () => {
    const { h, kept } = await restoredOlder({ waiting: true });
    const store = await opened(h);
    expect(h.logs).toEqual([KEPT_FILE_UNKNOWN_LINE]);
    const record = (await recordOf(store))!;
    await put(store, { 'mcpack/sink': { v: 0, evidenceSeq: record.kept!.evidenceSeq, seq: record.restatementSeq } });
    await look(store, h);
    expect((await recordOf(store))!.kept).toBeNull();
    expect(readFileSync(keptOf(h)).equals(kept)).toBe(true);
    await store.close();
  });

  /** A journal compacted once, its kept file waiting: always the same number of records. */
  async function compacted(): Promise<{ readonly h: JournalHome; readonly store: FileStateStore; readonly kept: Buffer }> {
    const h = await home();
    const store = await opened(h);
    await evidence(store);
    expect(await compactNow(store)).toMatchObject({ done: true, keptFile: true });
    return { h, store, kept: readFileSync(keptOf(h)) };
  }

  it.each([
    ['text', () => Buffer.from('not a journal')],
    ['no bytes', () => Buffer.alloc(0)],
    ['the replaced journal without its last byte', (bytes: Buffer) => bytes.subarray(0, -1)],
    ['the replaced journal with a bit of its last batch flipped', (bytes: Buffer) => Buffer.from(bytes.map((b, i) => (i === bytes.length - 5 ? b ^ 1 : b)))],
    [
      'another journal that ends at the same seq',
      async () => {
        const other = await compacted();
        await other.store.close();
        return other.kept;
      },
    ],
  ])('one that is %s proves nothing: it stays, though the record says nothing waits', async (_, change) => {
    const { h, store, kept } = await compacted();
    await drained(store);
    await look(store, h);
    expect(existsSync(keptOf(h))).toBe(false);
    await store.close();
    const changed = await change(kept);
    writeFileSync(keptOf(h), changed);
    await (await opened(h)).close();
    expect(h.logs).toEqual([KEPT_FILE_UNKNOWN_LINE]);
    expect(readFileSync(keptOf(h)).equals(changed)).toBe(true);
    // The whole one is the file the record settled.
    writeFileSync(keptOf(h), kept);
    await (await opened(h)).close();
    expect(existsSync(keptOf(h))).toBe(false);
    expect(h.logs).toHaveLength(1);
  });

  it('a last batch over 64 KiB is read whole; journals an earlier 2.0 build wrote (format 1) are judged the same', async () => {
    const h = await home();
    let store = await opened(h);
    await evidence(store);
    await put(store, Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, 'MCJ1'.repeat(2_000)])));
    expect(await compactNow(store)).toMatchObject({ done: true, keptFile: true });
    const kept = readFileSync(keptOf(h));
    expect(batchesOf(kept).at(-1)!.length).toBeGreaterThan(64 * 1024);
    await drained(store);
    await look(store, h);
    await store.close();
    const formatOne = (bytes: Uint8Array): Buffer => Buffer.concat(batchesOf(bytes).map((batch) => withHeader(batch, { format: 1 })));
    writeFileSync(pathOf(h), formatOne(readFileSync(pathOf(h))));
    writeFileSync(keptOf(h), formatOne(kept));
    store = await opened(h);
    expect(existsSync(keptOf(h))).toBe(false);
    expect(h.logs).toEqual([]);
    await store.close();
  });

  it('the lines [DOCUMENTED]', () => {
    expect(KEPT_FILE_UNRECORDED_LINE).toBe(
      "MCPack: warning: the journal lost the record of its last compaction (an accepted truncation), so it isn't known whether the evidence in journal.kept " +
        'was sent. The file stays until the evidence sink has all of it: what the sink had not acknowledged by that compaction is sent again from it. ' +
        'See docs/journal.md (A kept file whose evidence may not be sent).',
    );
    expect(KEPT_FILE_UNKNOWN_LINE).toBe(
      "MCPack: warning: journal.kept isn't the journal that this one's last compaction replaced, or can't be read, so it isn't known whether its evidence " +
        'was sent. It stays; the next compaction renames it journal.kept-<unix ms>. See docs/journal.md (A kept file whose evidence may not be sent).',
    );
    expect(keptFileSetAsideLine('journal.kept-1700000000000')).toBe(
      "MCPack: warning: compaction renamed journal.kept to journal.kept-1700000000000, as it isn't known whether its evidence was sent. MCPack neither reads " +
        'nor deletes that file, deleted data in it included: check it, then move it away. See docs/journal.md (A kept file whose evidence may not be sent).',
    );
  });
});

describe('a crash at every step', () => {
  /** File operations that die at the `nth` one once armed: it and every later one fail, as if the process were gone. */
  function dying(): { readonly raw: RawFs; arm(nth: number): void; readonly count: () => number } {
    let left = Number.POSITIVE_INFINITY;
    let armed = false;
    let count = 0;
    const raw = Object.fromEntries(
      Object.entries(nodeRawFs).map(([op, run]) => [
        op,
        async (...args: unknown[]) => {
          if (armed) {
            count += 1;
            left -= 1;
            if (left <= 0) throw sysError('EIO', op);
          }
          return (run as (...a: unknown[]) => unknown).call(nodeRawFs, ...args);
        },
      ]),
    ) as unknown as RawFs;
    return { raw, arm: (nth) => ((armed = true), (left = nth)), count: () => count };
  }

  it.each([
    ['with evidence unsent, then its settle', false, false],
    ['with nothing to wait for', true, false],
    ["with evidence unsent, beside a kept file that isn't this journal's", false, true],
  ])('a compaction %s: the next start raises no false alarm, and every record is in the sink or still to be sent', async (_, caughtUp, foreign) => {
    const stranger = Buffer.from('another history');
    let steps = 0;
    for (let nth = 1; ; nth += 1) {
      const h = await home();
      const fs = dying();
      const store = await opened(h, { fileOps: createFileOps(fs.raw) });
      const ids = [await evidence(store)];
      await put(store, { 'plan/a': { spent: 3 } });
      const received: string[] = caughtUp ? (await drained(store)).ids : [];
      if (foreign) writeFileSync(keptOf(h), stranger);
      fs.arm(nth);
      const act = async (): Promise<void> => {
        await compactNow(store);
        if (caughtUp || foreign) return;
        // As the drain does: the sink gets the records, then their position is recorded; the duty then settles the file.
        const record = (await recordOf(store))!;
        for (const r of await store.readAfter(0, { limit: 1_000 })) if (r.kind === 'evidence') received.push((r.record as unknown as EvidenceRecord).decisionId);
        await put(store, { 'mcpack/sink': { v: 0, evidenceSeq: record.kept!.evidenceSeq, seq: record.restatementSeq } });
        await look(store, h);
      };
      await act().catch(() => undefined);
      const died = fs.count() >= nth;
      await store.close().catch(() => undefined);
      const before = existsSync(keptOf(h)) ? readFileSync(keptOf(h)) : null;
      h.logs.length = 0;

      const again = await opened(h);
      const label = `step ${nth}`;
      const strangers = [KEPT_FILE, ...setAside(h)].filter((name) => existsSync(join(h.dir, name)) && readFileSync(join(h.dir, name)).equals(stranger));
      expect([label, strangers.length]).toEqual([label, foreign ? 1 : 0]);
      expect([label, h.logs]).toEqual([label, before?.equals(stranger) === true ? [KEPT_FILE_UNKNOWN_LINE] : []]);
      expect((await again.get('plan/a'))?.value).toEqual({ spent: 3 });
      expect(existsSync(join(h.dir, SNAPSHOT_TEMP_FILE))).toBe(false);
      expect([label, [...received, ...(await drained(again)).ids]]).toEqual([label, expect.arrayContaining(ids)]);
      await again.close();
      expect((await cli('journal', 'verify', h.dir)).code).toBe(0);
      if (!died) break;
      steps = nth;
    }
    // Every operation of the compaction was one of the steps.
    expect(steps).toBeGreaterThan(15);
  });
});
