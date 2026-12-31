/**
 * `journal.kept` is never deleted on a guess (ADR-001 §4.6 step 4; `keptFileStanding` in `src/journal/compaction.ts`):
 * an empty or missing journal beside it refuses the start, an accepted truncation that cut the compaction record leaves
 * it waiting for the sink, and one that isn't this journal's stays until a compaction gives it another name.
 */
import { appendFileSync, copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { EvidenceBuffer } from '../src/evidence/buffer.js';
import { createEvidenceDrain, evidenceMissingLine, KEPT_FILE_READ_AGAIN_LINE, keptFileUnreadLine, readPosition } from '../src/evidence/drain.js';
import { fileEvidenceSink } from '../src/evidence/file-sink.js';
import type { EvidenceSink } from '../src/evidence/sink.js';
import {
  COMPACTION_KEY,
  createCompactionDuty,
  journalLostMessage,
  KEPT_FILE,
  KEPT_FILE_UNKNOWN_LINE,
  KEPT_FILE_UNRECORDED_LINE,
  keptFileSetAsideLine,
  keptFileUnreadableMessage,
  readCompactionRecord,
  SNAPSHOT_TEMP_FILE,
} from '../src/journal/compaction.js';
import type { DutyHandle } from '../src/journal/duties.js';
import { createFileStateStore, JOURNAL_FILE } from '../src/journal/file-store.js';
import type { FileStateStore } from '../src/journal/file-store.js';
import { createFileOps, nodeRawFs } from '../src/journal/fileops.js';
import type { RawFs } from '../src/journal/fileops.js';
import { decodeHeader, FORMAT_VERSION, HEADER_BYTES } from '../src/journal/format.js';
import { JournalDamagedError } from '../src/journal/recover.js';
import { runMcpackCli } from '../src/journal/tool.js';
import { createGateClock } from '../src/state/memory-store.js';
import { buildClockEvidence, evidenceKey } from '../src/state/records.js';
import type { EvidenceRecord } from '../src/state/store.js';
import { sysError } from './support/fault-fs.js';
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
    durableWaitTimeoutMs: 30_000,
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

/**
 * The gate's own drain over `store`, run until the sink has everything; resolves with what the sink got and the
 * drain's operator lines. `dies`: the sink holds what it got, but no acknowledgement is ever recorded (a crash).
 */
async function drained(
  store: FileStateStore,
  options: { readonly dies?: boolean; readonly to?: EvidenceSink } = {},
): Promise<{ readonly seqs: number[]; readonly ids: string[]; readonly lines: string[] }> {
  const got: EvidenceRecord[] = [];
  const lines: string[] = [];
  const sink = {
    name: 'collecting',
    destination: 'test:kept',
    write: async (batch: readonly EvidenceRecord[], signal: AbortSignal) => {
      got.push(...batch);
      if (options.dies === true) throw new Error('gone');
      return options.to?.write(batch, signal) ?? { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq };
    },
    close: async () => undefined,
  } as EvidenceSink;
  const buffer = new EvidenceBuffer({ limitBytes: 1e9, log: (line) => lines.push(line) });
  const drain = createEvidenceDrain({ store, sink, buffer, sinkTimeoutMs: 30_000, gateNow: () => T0, delayMs: 1, pollMs: 20, sendIntervalMs: 0 });
  const position = readPosition(await store.get('mcpack/sink'));
  await buffer.start({ freeBytes: async () => 1e12, ackedEvidenceSeq: position.evidenceSeq });
  try {
    await drain.start(position);
    await vi.waitFor(() => (options.dies === true ? expect(got).not.toEqual([]) : expect(drain.status().position.evidenceSeq).toBe(buffer.headEvidenceSeq)), { timeout: 60_000 });
  } finally {
    await drain.stop();
  }
  // The position is committed `durable: false`: a compaction before its flush doesn't see it. A sink that died has none.
  if (options.dies !== true) await store.flush();
  return { seqs: got.map((r) => r.evidenceSeq), ids: got.map((r) => r.decisionId), lines };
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
});

describe('a kept file away, damaged or unreadable when its evidence is due', () => {
  /**
   * A compacted journal: the sink has evidence 1 and 2; 3 (`ids[0]`) and 4 (`ids[1]`) are in the kept file, in batches
   * of their own; 5 is the snapshot's first record. `cut`: the compaction record and the sink's position are cut off
   * by an accepted truncation. `settled`: all of it was sent, and the file is still there.
   */
  async function due(how: 'waits' | 'cut' | 'settled'): Promise<{ readonly h: JournalHome; readonly kept: Buffer; readonly ids: readonly string[] }> {
    const h = await home();
    const store = await opened(h);
    await evidence(store);
    if (how === 'cut') await fill(store);
    await drained(store);
    const ids = [await evidence(store), await evidence(store)];
    expect(await compactNow(store)).toMatchObject({ done: true, keptFile: true });
    expect((await recordOf(store))!.kept!.evidenceSeq).toBe(5);
    const kept = readFileSync(keptOf(h));
    if (how === 'settled') {
      await drained(store);
      await look(store, h);
      writeFileSync(keptOf(h), kept, { mode: 0o600 });
    }
    await store.close();
    if (how === 'cut') await loseRecord(h);
    return { h, kept, ids };
  }

  const flipped = (bytes: Buffer, at: number): Buffer => Buffer.from(bytes.map((b, i) => (i === at ? b ^ 1 : b)));
  /** What happens to the kept file before a start. */
  const obstacles = {
    away: () => null,
    'damaged at its end': (kept: Buffer) => flipped(kept, kept.length - 5),
    'damaged where evidence 3 is': (kept: Buffer, id: string) => flipped(kept, kept.indexOf(id)),
    'damaged in the header before evidence 3': (kept: Buffer, id: string) => flipped(kept, kept.subarray(0, kept.indexOf(id)).lastIndexOf('MCJ1') + 9),
  };
  type Obstacle = keyof typeof obstacles;
  const meet = (h: JournalHome, obstacle: Obstacle, kept: Buffer, id: string): Buffer | null => {
    const bytes = obstacles[obstacle](kept, id);
    if (bytes === null) rmSync(keptOf(h));
    else writeFileSync(keptOf(h), bytes);
    return bytes;
  };

  // From where the evidence can't be sent, and through where. A position the truncation cut is known only from the kept file.
  it.each<['waits' | 'cut', Obstacle, number, number]>([
    ['waits', 'away', 3, 4],
    ['waits', 'damaged at its end', 3, 4],
    ['waits', 'damaged where evidence 3 is', 3, 3],
    ['waits', 'damaged in the header before evidence 3', 3, 4],
    ['cut', 'away', 1, 4],
    ['cut', 'damaged at its end', 1, 4],
    ['cut', 'damaged where evidence 3 is', 3, 3],
    ['cut', 'damaged in the header before evidence 3', 3, 4],
  ])('its record %s, the file %s: the drain names what it can\'t send (%i to %i) and goes on; whole again, the file is never deleted, and a compaction renames it', async (how, obstacle, from, through) => {
    const { h, kept, ids } = await due(how);
    const damaged = meet(h, obstacle, kept, ids[0]!);
    let store = await opened(h);
    const sink = fileEvidenceSink({ dir: join(h.root, 'evidence') });
    const first = await drained(store, { to: sink });
    await sink.close();
    expect(first.lines).toEqual([evidenceMissingLine(from, through)]);
    expect(first.seqs).toEqual(first.seqs.map((_, i) => through + 1 + i));
    expect(ids.map((id) => first.ids.includes(id))).toEqual([false, through === 3]);
    // The position is what the sink acknowledged, and says what was skipped before it.
    expect((await store.get('mcpack/sink'))?.value).toMatchObject({ evidenceSeq: first.seqs.at(-1), skipped: { evidenceSeq: through } });
    await look(store, h);
    await look(store, h);
    if (damaged !== null) expect(readFileSync(keptOf(h)).equals(damaged)).toBe(true);
    await store.close();

    writeFileSync(keptOf(h), kept);
    for (let i = 0; i < 2; i += 1) {
      h.logs.length = 0;
      store = await opened(h);
      expect(h.logs).toEqual([KEPT_FILE_UNKNOWN_LINE]);
      expect((await drained(store)).lines).toEqual([]);
      await look(store, h);
      await look(store, h);
      expect(readFileSync(keptOf(h)).equals(kept)).toBe(true);
      await store.close();
    }
    store = await opened(h);
    expect(await compactNow(store)).toMatchObject({ done: true });
    const [name] = setAside(h);
    expect(h.logs.at(-1)).toBe(keptFileSetAsideLine(name!));
    expect(readFileSync(join(h.dir, name!)).equals(kept)).toBe(true);
    // The next kept file begins after what was skipped: it goes as any other.
    await evidence(store);
    await drained(store);
    await look(store, h);
    expect(await compactNow(store)).toMatchObject({ done: true });
    await drained(store);
    await look(store, h);
    expect(existsSync(keptOf(h))).toBe(false);
    await store.close();
  });

  it.each<['waits' | 'cut', Obstacle]>([
    ['waits', 'away'],
    ['cut', 'away'],
    ['cut', 'damaged at its end'],
    ['cut', 'damaged where evidence 3 is'],
  ])('its record %s, the file %s at a start that sent nothing: whole again, all of its evidence is sent from it, and then it goes', async (how, obstacle) => {
    const { h, kept, ids } = await due(how);
    meet(h, obstacle, kept, ids[0]!);
    await (await opened(h)).close();
    writeFileSync(keptOf(h), kept);
    const store = await opened(h);
    const { ids: got, seqs, lines } = await drained(store);
    expect([lines, seqs[0], ids.every((id) => got.includes(id))]).toEqual([[], 3, true]);
    await look(store, h);
    expect(existsSync(keptOf(h))).toBe(false);
    expect(h.logs.filter((line) => line === KEPT_FILE_UNRECORDED_LINE)).toHaveLength(how === 'cut' ? 1 : 0);
    await store.close();
  });

  it.each(['waits', 'cut'] as const)('its record %s: a crash after the sink got what follows, before that was recorded: the skip is on disk, so no later start takes the file for sent or goes back to it', async (how) => {
    const { h, kept } = await due(how);
    rmSync(keptOf(h));
    let store = await opened(h);
    expect((await drained(store, { dies: true })).seqs[0]).toBe(5);
    const acked = how === 'waits' ? 2 : 0;
    expect((await store.get('mcpack/sink'))?.value).toMatchObject({ evidenceSeq: acked, skipped: { evidenceSeq: 4 } });
    await store.close();
    writeFileSync(keptOf(h), kept);
    h.logs.length = 0;
    store = await opened(h);
    const { seqs, lines } = await drained(store);
    expect([h.logs, lines, seqs[0]]).toEqual([[KEPT_FILE_UNKNOWN_LINE], [evidenceMissingLine(acked + 1, 4)], 5]);
    await look(store, h);
    expect(readFileSync(keptOf(h)).equals(kept)).toBe(true);
    await store.close();
  });

  /** File operations whose `open` or `read` of the kept file fails while `on`, after `skip` that succeed. */
  function unreadable(h: JournalHome, op: 'open' | 'read', skip = 0): { on: boolean; hits: number; readonly raw: RawFs } {
    const fds = new Set<number>();
    let left = skip;
    const fails = (which: string, ours: boolean): boolean => {
      const now = ours && fault.on && which === op && (left -= 1) < 0;
      if (now) fault.hits += 1;
      return now;
    };
    const fault = {
      on: true,
      hits: 0,
      raw: {
        ...nodeRawFs,
        open: async (path: string, ...rest: never[]) => {
          if (fails('open', path === keptOf(h))) throw sysError('EACCES', 'open');
          const fd = await nodeRawFs.open(path, ...(rest as unknown as [string]));
          if (path === keptOf(h)) fds.add(fd);
          else fds.delete(fd);
          return fd;
        },
        read: async (fd: number, ...rest: never[]) => {
          if (fails('read', fds.has(fd))) throw sysError('EIO', 'read');
          return nodeRawFs.read(fd, ...(rest as unknown as [Uint8Array, number, number, number]));
        },
      } as unknown as RawFs,
    };
    return fault;
  }

  it.each<['waits' | 'cut' | 'settled', 'open' | 'read', number]>([
    ['waits', 'open', 0],
    ['waits', 'read', 0],
    ['settled', 'open', 0],
    ['cut', 'open', 0],
    ['cut', 'read', 0],
    // The end of it is read twice before the whole file is: a bad block inside.
    ['cut', 'read', 2],
  ])('its record %s, its %s fails (after %i): every start refuses and changes nothing, verify agrees; readable again, all of it is sent and it goes', async (how, op, skip) => {
    const { h, kept, ids } = await due(how);
    // A torn tail, which a start that goes on would cut off.
    if (skip === 0) appendFileSync(pathOf(h), kept.subarray(0, 9));
    const journal = readFileSync(pathOf(h));
    const files = readdirSync(h.dir).sort();
    const message = keptFileUnreadableMessage(op === 'open' ? 'EACCES' : 'EIO');
    for (let i = 0; i < 2; i += 1) {
      await expect(storeOf(h, { fileOps: createFileOps(unreadable(h, op, skip).raw) }).open()).rejects.toThrow(message);
      expect([readdirSync(h.dir).sort(), readFileSync(pathOf(h)).equals(journal), readFileSync(keptOf(h)).equals(kept)]).toEqual([files, true, true]);
    }
    if (skip === 0) {
      let err = '';
      const io = { stdout: { write: () => undefined }, stderr: { write: (text: string) => (err += text) }, fileOps: createFileOps(unreadable(h, op).raw) };
      expect([await runMcpackCli(['journal', 'verify', h.dir], io), err]).toEqual([4, `${message}\n`]);
    }
    const store = await opened(h);
    const { ids: got, lines } = await drained(store);
    await look(store, h);
    expect([lines, ids.every((id) => got.includes(id)), existsSync(keptOf(h))]).toEqual([[], how !== 'settled', false]);
    await store.close();
  });

  it('an I/O error once the gate runs skips nothing, deletes nothing and renames nothing: it is tried again', async () => {
    const { h, kept, ids } = await due('waits');
    const fault = unreadable(h, 'read');
    fault.on = false;
    const store = await opened(h, { fileOps: createFileOps(fault.raw) });
    fault.on = true;
    await expect(drained(store)).rejects.toThrow(keptFileUnreadableMessage('EIO'));
    fault.on = false;
    const { ids: got, lines } = await drained(store);
    expect([lines, ids.every((id) => got.includes(id))]).toEqual([[], true]);
    fault.on = true;
    await look(store, h);
    expect(h.logs.at(-1)).toContain("couldn't delete its kept file (journal.kept), which nothing waits for (EIO).");
    await put(store, { k: 1 });
    await expect(compactNow(store)).rejects.toMatchObject({ code: 'EIO' });
    expect([readFileSync(keptOf(h)).equals(kept), setAside(h)]).toEqual([true, []]);
    fault.on = false;
    expect(await compactNow(store)).toMatchObject({ done: true });
    expect(setAside(h)).toEqual([]);
    await store.close();
  });

  it.each(['open', 'read'] as const)('one passing I/O error (%s) while the gate runs, and no new evidence after it: it is said once, all of it is sent, and that is said once', async (op) => {
    const { h, ids } = await due('waits');
    const fault = unreadable(h, op);
    fault.on = false;
    const store = await opened(h, { fileOps: createFileOps(fault.raw) });
    const unread = keptFileUnreadLine(op === 'open' ? 'EACCES' : 'EIO');
    const got: string[] = [];
    const lines: string[] = [];
    const sink = {
      name: 'collecting',
      destination: 'test:kept',
      write: async (batch: readonly EvidenceRecord[]) => (got.push(...batch.map((r) => r.decisionId)), { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq }),
      close: async () => undefined,
    } as EvidenceSink;
    const buffer = new EvidenceBuffer({ limitBytes: 1e9, log: (line) => lines.push(line) });
    // A copy that takes the duty reads what it has to send from the files, as a sender does whose window is empty.
    const duty = { held: false, lockHeld: true, fence: () => ({}) };
    const drain = createEvidenceDrain({ store, sink, buffer, duty, sinkTimeoutMs: 30_000, gateNow: () => T0, delayMs: 1, pollMs: 20, sendIntervalMs: 0, backoffMs: { min: 5, max: 50 } });
    const position = readPosition(await store.get('mcpack/sink'));
    await buffer.start({ freeBytes: async () => 1e12, ackedEvidenceSeq: position.evidenceSeq });
    try {
      await drain.start(position);
      fault.on = true;
      duty.held = true;
      await drain.dutyStarted();
      // A failure since the duty was taken: one before it, in a poll, is no test of what comes after.
      const { hits } = fault;
      await vi.waitFor(() => expect(fault.hits).toBeGreaterThan(hits), { timeout: 60_000, interval: 1 });
      fault.on = false;
      await vi.waitFor(() => expect(drain.status().position.evidenceSeq).toBe(buffer.headEvidenceSeq), { timeout: 30_000 });
    } finally {
      await drain.stop();
    }
    expect([lines, got.slice(0, 2)]).toEqual([[unread, KEPT_FILE_READ_AGAIN_LINE], ids]);
    await store.close();
  });

  const step = (): { readonly done: () => void; readonly reached: Promise<void> } => {
    let done = (): void => undefined;
    const reached = new Promise<void>((resolve) => (done = resolve));
    return { done, reached };
  };
  const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  /** Runs `read` so that it judges the kept file a compaction just made, and the compaction ends before that judgement does. */
  async function whileCompacting<T>(h: JournalHome, prepare: (store: FileStateStore) => Promise<void>, read: (store: FileStateStore) => Promise<T>): Promise<{ readonly store: FileStateStore; readonly result: T }> {
    const [linked, judging, compacted] = [step(), step(), step()];
    let armed = false;
    let opens = 0;
    const raw: RawFs = {
      ...nodeRawFs,
      rename: async (from, to) => {
        if (armed && to === pathOf(h)) {
          linked.done();
          await judging.reached;
        }
        return nodeRawFs.rename(from, to);
      },
      open: async (file, ...rest) => {
        // The second time is for the file's last record: the journal's first is read by then.
        if (armed && file === keptOf(h) && (opens += 1) === 2) {
          judging.done();
          await compacted.reached;
        }
        return nodeRawFs.open(file, ...rest);
      },
    };
    const store = await opened(h, { fileOps: createFileOps(raw) });
    await prepare(store);
    armed = true;
    const compaction = compactNow(store);
    await linked.reached;
    const result = read(store);
    await judging.reached;
    expect(await compaction).toMatchObject({ done: true, keptFile: true });
    compacted.done();
    return { store, result: await result };
  }
  /** A journal that opens with a snapshot whose kept file is gone, all its evidence sent; then three records the sink doesn't have. */
  const threeWait = async (h: JournalHome, store: FileStateStore, ids: string[]): Promise<void> => {
    await evidence(store);
    await drained(store);
    await compactNow(store);
    await drained(store);
    await look(store, h);
    expect(existsSync(keptOf(h))).toBe(false);
    for (let i = 0; i < 3; i += 1) ids.push(await evidence(store));
  };
  const idsOf = (records: readonly unknown[]): (string | undefined)[] => records.map((r) => (r as { readonly record?: EvidenceRecord }).record?.decisionId);

  it('a compaction ends while a read (hold events, say) judges its kept file: that verdict is dropped, so the read and the drain after it find what waits there', async () => {
    const h = await home();
    const ids: string[] = [];
    const { store, result } = await whileCompacting(h, (s) => threeWait(h, s, ids), (s) => s.readAfter(0));
    expect(idsOf(result)).toEqual(expect.arrayContaining(ids));
    expect(idsOf(await store.readAfter(0))).toEqual(expect.arrayContaining(ids));
    const { ids: got, lines } = await drained(store);
    expect([lines, got.slice(0, 3)]).toEqual([[], ids]);
    await look(store, h);
    expect(existsSync(keptOf(h))).toBe(false);
    await store.close();
  });

  it("the same while the drain itself reads, the sink's position lost: only what is in neither file is named", async () => {
    const h = await home();
    const ids: string[] = [];
    const lose = async (s: FileStateStore): Promise<void> => {
      await threeWait(h, s, ids);
      await put(s, { 'mcpack/sink': null });
    };
    const { store, result } = await whileCompacting(h, lose, (s) => drained(s));
    expect(result.ids.slice(-4, -1)).toEqual(ids);
    expect(result.lines).toEqual([evidenceMissingLine(1, 2)]);
    await look(store, h);
    expect(existsSync(keptOf(h))).toBe(false);
    await store.close();
  });

  it('another copy compacted, and this one catches up while it judges the new kept file: that verdict, of the file it followed before, is dropped', async () => {
    const h = await home();
    const locks = memoryLocks();
    const ids: string[] = [];
    let during: (() => Promise<void>) | undefined;
    let opens = 0;
    const raw: RawFs = {
      ...nodeRawFs,
      open: async (file, ...rest) => {
        if (during !== undefined && file === keptOf(h) && (opens += 1) === 2) await during();
        return nodeRawFs.open(file, ...rest);
      },
    };
    const holder = await opened(h, { locks });
    const other = await opened(h, { locks, fileOps: createFileOps(raw) });
    await threeWait(h, holder, ids);
    await other.catchUp();
    expect(await compactNow(holder)).toMatchObject({ done: true, keptFile: true });
    during = () => other.catchUp();
    expect(idsOf(await other.readAfter(0))).toEqual(expect.arrayContaining(ids));
    expect(opens).toBeGreaterThan(2);
    await other.close();
    await holder.close();
  });

  it('a copy stopped inside the snapshot of a file another copy compacted names no evidence as missing: the view it judges by is not whole', async () => {
    const h = await home();
    const locks = memoryLocks();
    const holder = await opened(h, { locks });
    const other = await opened(h, { locks });
    await evidence(holder);
    const lines: string[] = [];
    const buffer = new EvidenceBuffer({ limitBytes: 1e9, log: (line) => lines.push(line) });
    const sink = { name: 'none', destination: 'test:none', write: async () => Promise.reject(new Error('not the holder')), close: async () => undefined } as EvidenceSink;
    const duty = { held: false, lockHeld: false, fence: () => null };
    const drain = createEvidenceDrain({ store: other, sink, buffer, duty, sinkTimeoutMs: 30_000, gateNow: () => T0, delayMs: 1, pollMs: 600_000, sendIntervalMs: 0 });
    await other.catchUp();
    await buffer.start({ freeBytes: async () => 1e12, ackedEvidenceSeq: 0 });
    await drain.start(readPosition(undefined));
    await vi.waitFor(() => expect(buffer.headEvidenceSeq).toBeGreaterThan(0));

    // The holder's sink gets two more records. Its snapshot takes two batches, the sink's position in the second one.
    for (let i = 0; i < 2; i += 1) await evidence(holder);
    for (let i = 0; i < 60; i += 1) await put(holder, Object.fromEntries(Array.from({ length: 10 }, (_, j) => [`a${i}-${j}`, 'x'.repeat(8_000)])));
    await drained(holder);
    expect(await compactNow(holder)).toMatchObject({ done: true, keptFile: false });
    const bytes = readFileSync(pathOf(h));
    const batches = batchesOf(bytes);
    expect(batches.length).toBeGreaterThan(1);
    expect(Buffer.from(batches[0]!).includes('"mcpack/sink"')).toBe(false);
    writeFileSync(pathOf(h), Buffer.concat([batches[0]!, withHeader(batches[1]!, { format: FORMAT_VERSION + 1 })]));

    await other.catchUp();
    expect(other.journalMetrics().state).toBe('failed');
    expect(await other.get('mcpack/sink')).toBeUndefined();
    drain.notify();
    await pause(500);
    expect(lines.filter((line) => line.includes('evidence'))).toEqual([]);
    await expect(other.readAfter(0)).resolves.not.toEqual([]);
    await drain.stop();
    await other.close();
    await holder.close();
  });

  it("a read during a compaction's own change of files waits and has the new file's records; refused when the copy closes meanwhile", async () => {
    for (const closes of [false, true]) {
      const h = await home();
      const [deleting, deleted] = [step(), step()];
      let armed = false;
      const raw: RawFs = {
        ...nodeRawFs,
        unlink: async (file) => {
          if (armed && file === keptOf(h)) {
            deleting.done();
            await deleted.reached;
          }
          return nodeRawFs.unlink(file);
        },
      };
      const store = await opened(h, { fileOps: createFileOps(raw) });
      await evidence(store);
      await drained(store);
      armed = true;
      const compaction = compactNow(store);
      // The journal is the new file by now, and the view still the old one's: nothing waits for the kept file, so it goes first.
      await deleting.reached;
      let settled = false;
      const read = store.readAfter(0).finally(() => (settled = true));
      const outcome = read.then((records) => idsOf(records), (error: Error) => error);
      await pause(100);
      expect(settled).toBe(false);
      const closing = closes ? store.close() : undefined;
      if (closes) expect(await outcome).toBeInstanceOf(Error);
      deleted.done();
      expect(await compaction).toMatchObject({ done: true, keptFile: false });
      if (!closes) expect(await outcome).toEqual(idsOf(await store.readAfter(0)));
      await (closing ?? store.close());
    }
  });

  it('the kept file is replaced by its whole copy while a read judges the damaged one: judged again, so the read has all of it', async () => {
    const { h, kept, ids } = await due('waits');
    writeFileSync(keptOf(h), flipped(kept, kept.length - 5));
    let armed = false;
    let opens = 0;
    const raw: RawFs = {
      ...nodeRawFs,
      open: async (file, ...rest) => {
        if (armed && file === keptOf(h) && (opens += 1) === 2) {
          const whole = join(h.root, 'whole');
          writeFileSync(whole, kept, { mode: 0o600 });
          renameSync(whole, keptOf(h));
        }
        return nodeRawFs.open(file, ...rest);
      },
    };
    const store = await opened(h, { fileOps: createFileOps(raw) });
    armed = true;
    expect(idsOf(await store.readAfter(0))).toEqual(expect.arrayContaining([...ids]));
    await store.close();
  });

  it('before the drain says evidence is gone it looks at the kept file again, whatever an earlier read found: mended in place, all of it is sent', async () => {
    const { h, kept, ids } = await due('waits');
    writeFileSync(keptOf(h), flipped(kept, kept.length - 5));
    const store = await opened(h);
    expect(idsOf(await store.readAfter(0))).not.toEqual(expect.arrayContaining([ids[0]]));
    const { ino } = statSync(keptOf(h));
    writeFileSync(keptOf(h), kept);
    expect(statSync(keptOf(h))).toMatchObject({ ino, size: kept.length });
    const { ids: got, lines } = await drained(store);
    expect([lines, got.slice(0, 2)]).toEqual([[], ids]);
    await store.close();
  });

  it("the position alone lost (a cut right after the compaction record), the kept file opening with a snapshot: sent from its first evidence record", async () => {
    const h = await home();
    let store = await opened(h);
    await evidence(store);
    for (let i = 0; i < 2; i += 1) {
      expect(await compactNow(store)).toMatchObject({ done: true, keptFile: true });
      if (i === 0) await drained(store);
      if (i === 0) await look(store, h);
      if (i === 0) await evidence(store);
    }
    await put(store, { 'mcpack/sink': null });
    await store.close();
    store = await opened(h);
    const { seqs, lines } = await drained(store);
    expect(lines).toEqual([evidenceMissingLine(1, 2)]);
    expect(seqs.slice(0, 3)).toEqual([3, 4, 5]);
    await look(store, h);
    expect([existsSync(keptOf(h)), h.logs]).toEqual([false, []]);
    await store.close();
  });

  it("another journal that ends at the awaited one's seq: its evidence is never sent as this one's", async () => {
    const { h } = await due('waits');
    const other = await due('waits');
    writeFileSync(keptOf(h), other.kept);
    const store = await opened(h);
    const { ids, lines } = await drained(store);
    expect([h.logs, lines, other.ids.some((id) => ids.includes(id))]).toEqual([[KEPT_FILE_UNKNOWN_LINE], [evidenceMissingLine(3, 4)], false]);
    await look(store, h);
    expect(readFileSync(keptOf(h)).equals(other.kept)).toBe(true);
    await store.close();
  });

  it.each([
    ['before it reads a batch (its descriptor is closed since)', 3, false],
    ['after it read one (the next batch it looks for is the new file\'s)', 4, true],
  ])('a compaction while a page is read, %s, hides no evidence: the page is read again', async (_, nth, after) => {
    const h = await home();
    let reads = -1;
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let waiting = (): void => undefined;
    const stalled = new Promise<void>((resolve) => (waiting = resolve));
    const raw = {
      ...nodeRawFs,
      read: async (...args: never[]) => {
        const stall = reads >= 0 && (reads += 1) === nth;
        const read = (): Promise<never> => (nodeRawFs.read as (...a: never[]) => Promise<never>)(...args);
        const early = stall && after ? await read() : undefined;
        if (stall) {
          waiting();
          await held;
        }
        return early ?? read();
      },
    } as unknown as RawFs;
    const store = await opened(h, { fileOps: createFileOps(raw) });
    for (let i = 0; i < 6; i += 1) await evidence(store);
    reads = 0;
    const page = store.readAfter(0);
    await stalled;
    expect(await compactNow(store)).toMatchObject({ done: true, keptFile: true });
    for (let i = 0; i < 6; i += 1) await evidence(store);
    release();
    const seqs = (await page).flatMap((r) => (r.kind === 'evidence' ? [r.record.evidenceSeq] : []));
    expect(seqs).toEqual(Array.from({ length: 14 }, (_seq, i) => i + 1));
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
        'was sent. The file stays until the evidence sink has all of it: what the sink had not acknowledged by that compaction is sent from it, as far as it can be read. ' +
        'See docs/journal.md (A kept file whose evidence may not be sent).',
    );
    expect(KEPT_FILE_UNKNOWN_LINE).toBe(
      "MCPack: warning: it isn't known whether the evidence in journal.kept was sent: the file isn't the journal that this one's last compaction replaced, or it is " +
        'damaged, or it was away or damaged when its evidence was due. It stays; the next compaction renames it journal.kept-<unix ms>. See docs/journal.md (A kept ' +
        'file whose evidence may not be sent).',
    );
    expect(keptFileUnreadableMessage('EACCES')).toBe(
      "MCPack: journal.kept (the journal from before the last compaction) is there but can't be read (EACCES), so it isn't known whether its evidence was sent, " +
        "and the gate won't start. Make it readable and start again, or, to go on without the evidence in it, move it out of the journal directory and keep it. " +
        "See docs/journal.md (When journal.kept can't be read).",
    );
    expect(evidenceMissingLine(3, 4)).toBe(
      "MCPack: warning: evidenceSeq 3 to 4 won't be sent: nothing records that the evidence sink acknowledged it, and it couldn't be read from the journal or from " +
        "journal.kept (missing, damaged, another journal's, or begun after it). Sending goes on at evidenceSeq 5. Check whether the sink has what is before it. " +
        "See docs/journal.md (Evidence that can't be sent).",
    );
    expect(evidenceMissingLine(3, 3)).toMatch(/^MCPack: warning: evidenceSeq 3 won't be sent: /);
    expect(keptFileUnreadLine('EIO')).toBe(
      "MCPack: warning: journal.kept can't be read (EIO), and evidence the sink hasn't acknowledged is read from it. Nothing after that evidence is sent until it " +
        "can be read; the gate tries again every few seconds and says when it goes on. See docs/journal.md (When journal.kept can't be read).",
    );
    expect(KEPT_FILE_READ_AGAIN_LINE).toBe('MCPack: journal.kept can be read again; sending evidence goes on.');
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
