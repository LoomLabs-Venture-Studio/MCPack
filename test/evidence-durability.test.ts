/**
 * Evidence is acknowledged only when it is on disk on both sides (Phase 22): the drain sends no record the journal may
 * still lose, and the file sink acknowledges none its own files may still lose. The disk is the model of
 * `support/power-cut.ts`, which drops what wasn't fsynced; every copy here is one view of it.
 */
import { copyFileSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EvidenceBuffer } from '../src/evidence/buffer.js';
import { createEvidenceDrain, readPosition, SINK_POSITION_KEY } from '../src/evidence/drain.js';
import type { DrainOptions, EvidenceDrain } from '../src/evidence/drain.js';
import { CHECKPOINTS_FILE, createFileEvidenceSink, evidenceFileName } from '../src/evidence/file-sink.js';
import type { FileSinkIo } from '../src/evidence/file-sink.js';
import type { Checkpoint, EvidenceSink } from '../src/evidence/sink.js';
import { KEPT_FILE } from '../src/journal/compaction.js';
import { prepareJournalDir } from '../src/journal/dir.js';
import { createFileStateStore, JOURNAL_FILE } from '../src/journal/file-store.js';
import type { FileStateStore } from '../src/journal/file-store.js';
import { createFileOps, nodeRawFs } from '../src/journal/fileops.js';
import type { LockName, LockProvider } from '../src/journal/locks.js';
import { recover } from '../src/journal/recover.js';
import { buildClockEvidence, evidenceKey } from '../src/state/records.js';
import type { EvidenceRecord } from '../src/state/store.js';
import { PowerCut } from './support/power-cut.js';
import type { DiskView, Image } from './support/power-cut.js';

// Room for a runner several times slower than the machine this was written on.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const run of cleanups.splice(0).reverse()) await run();
});

const POLICY = `sha384:${'4b'.repeat(48)}` as const;
const T0 = 1_760_000_000_000;
const signal = (): AbortSignal => new AbortController().signal;

/** One lock table for the copies of a deployment; a copy that dies gives its locks back, and takes no more. */
function lockTable(): (owner: object) => LockProvider {
  const held = new Map<LockName, object>();
  const gone = new Set<object>();
  return (owner) =>
    ({
      tryExclusive: (name: LockName) => !gone.has(owner) && !held.has(name) && held.set(name, owner) !== undefined,
      tryShared: () => true,
      release: (name: LockName) => void (held.get(name) === owner && held.delete(name)),
      held: (name: LockName) => (held.get(name) === owner ? 'exclusive' : null),
      close: () => {
        gone.add(owner);
        for (const [name, by] of held) if (by === owner) held.delete(name);
      },
    }) as unknown as LockProvider;
}

interface Copy {
  readonly disk: DiskView;
  readonly locks: LockProvider;
  readonly store: FileStateStore;
  readonly logs: string[];
  /** Commits one evidence record; resolves once the commit does. */
  write(): Promise<boolean>;
  /** Starts this copy's drain to the deployment's sink. */
  drain(over?: Partial<DrainOptions>): Promise<EvidenceDrain>;
  stopDrain(): Promise<void>;
  kill(): Promise<void>;
}

interface Deployment {
  readonly dir: string;
  /** The journal file's path. */
  readonly file: string;
  readonly sinkDir: string;
  readonly disk: PowerCut;
  /** What reached a sink's `write`, and the highest number a sink acknowledged. */
  readonly sent: EvidenceRecord[];
  acked: number;
  start(): Promise<Copy>;
}

async function deployment(): Promise<Deployment> {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'mcpack-durable-')));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const dir = await prepareJournalDir(join(root, 'journal'), { fileOps: quick() });
  const sinkDir = join(root, 'sink');
  mkdirSync(sinkDir, { mode: 0o700 });
  const disk = new PowerCut([dir, sinkDir]);
  const locksOf = lockTable();
  let n = 0;
  const d: Deployment = {
    dir,
    file: join(dir, JOURNAL_FILE),
    sinkDir,
    disk,
    sent: [],
    acked: 0,
    async start() {
      const view = disk.view();
      const locks = locksOf(view);
      const logs: string[] = [];
      const store = createFileStateStore({
        dir,
        fileOps: createFileOps(view.raw),
        locks,
        setting: { alg: 'sha384', contentKeyId: 'k1', principalKeyId: 'p1' },
        identity: { generation: 1, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode: 'enforce' },
        policyHash: POLICY,
        idleFlushMs: 1,
        log: (line) => logs.push(line),
      });
      await store.open();
      let dead = false;
      const file = createFileEvidenceSink({ dir: sinkDir }, view.io);
      const sink: EvidenceSink = {
        ...file,
        async write(batch, abort) {
          d.sent.push(...batch);
          const answer = await file.write(batch, abort);
          if (!dead) d.acked = Math.max(d.acked, answer.ackedThroughSeq);
          return answer;
        },
      };
      let drain: EvidenceDrain | undefined;
      const copy: Copy = {
        disk: view,
        locks,
        store,
        logs,
        async write() {
          const record = buildClockEvidence({ clock: { event: 'raised', wall: T0, highWater: T0, stepMs: 6_000 + (n += 1) }, policyHash: POLICY });
          return store.commit({ put: { [evidenceKey(record)]: record } }).then(({ ok }) => ok, () => false);
        },
        async drain(over = {}) {
          const buffer = new EvidenceBuffer({ limitBytes: 1e9, log: (line) => logs.push(line) });
          drain = createEvidenceDrain({ store, sink, buffer, sinkTimeoutMs: 30_000, gateNow: () => T0, delayMs: 1, pollMs: 5, sendIntervalMs: 0, backoffMs: { min: 1, max: 4 }, ...over });
          const position = readPosition(await store.get(SINK_POSITION_KEY));
          await buffer.start({ freeBytes: async () => 1e12, ackedEvidenceSeq: position.evidenceSeq });
          await drain.start(position);
          return drain;
        },
        stopDrain: async () => drain?.stop({ deadline: performance.now() + 20 }),
        async kill() {
          dead = true;
          await view.kill();
          locks.close();
          void drain?.stop({ deadline: performance.now() });
        },
      };
      cleanups.push(async () => {
        if (dead) return;
        await drain?.stop({ deadline: performance.now() + 5_000 });
        await file.close?.();
        await store.close({ timeoutMs: 5_000 });
      });
      return copy;
    },
  };
  return d;
}

const compact = (copy: Copy) => copy.store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} });
const linesOf = (bytes: Buffer | undefined): EvidenceRecord[] => (bytes?.toString('utf8') ?? '').split('\n').filter((line) => line.startsWith('{') && line.endsWith('}')).map((line) => JSON.parse(line) as EvidenceRecord);

/** What a start after the power cut finds: the journal's evidence (the kept file's too) and head, and the sink's records. */
async function afterCut(d: Deployment, image: Image): Promise<{ readonly head: number; readonly journal: Map<number, string>; readonly sink: Map<number, string> }> {
  const to = PowerCut.restore(image, d.dir, realpathSync(await mkdtemp(join(tmpdir(), 'mcpack-after-'))));
  try {
    mkdirSync(join(to, 'quarantine'), { recursive: true });
    const journal = new Map<number, string>();
    let head = 0;
    for (const name of [KEPT_FILE, JOURNAL_FILE]) {
      if (!readdirSync(to).includes(name)) continue;
      const found = await recover(join(to, name), quick(), {
        onBatch: ({ records }) => records.forEach((r) => r.kind === 'evidence' && journal.set(r.record.evidenceSeq, r.record.hash)),
      });
      head = found.evidenceSeq;
    }
    const files = [...(image.get(d.sinkDir) ?? [])].filter(([name]) => name.startsWith('evidence-'));
    return { head, journal, sink: new Map(files.flatMap(([, bytes]) => linesOf(bytes)).map((r) => [r.evidenceSeq, r.hash])) };
  } finally {
    rmSync(to, { recursive: true, force: true });
  }
}

/** Nothing sent is ahead of the journal the cut leaves, and nothing acknowledged is missing from the sink. */
async function expectDurable(d: Deployment, image = d.disk.cut(), acked = d.acked, sent: readonly EvidenceRecord[] = [...d.sent]): Promise<void> {
  const { head, journal, sink } = await afterCut(d, image);
  const ahead = sent.filter((r) => r.evidenceSeq > head || (journal.get(r.evidenceSeq) ?? r.hash) !== r.hash).map((r) => r.evidenceSeq);
  const hashes = new Map(sent.map((r) => [r.evidenceSeq, r.hash]));
  const missing = [...hashes].filter(([seq, hash]) => seq <= acked && sink.get(seq) !== hash).map(([seq]) => seq);
  expect({ ahead, missing }).toEqual({ ahead: [], missing: [] });
}

/** A file system whose fsyncs cost nothing, for what a test only sets up or reads. */
const quick = () => createFileOps({ ...nodeRawFs, fsync: async () => undefined });
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const acknowledged = (d: Deployment, evidenceSeq: number): Promise<void> => vi.waitFor(() => expect(d.acked).toBeGreaterThanOrEqual(evidenceSeq), { timeout: 30_000, interval: 5 });

/** `copy` writes one evidence record and stays between the append and its fsync, holding the write lock. */
async function beforeFsync(d: Deployment, copy: Copy): Promise<void> {
  const held = copy.disk.hold(d.file);
  cleanups.push(() => copy.kill());
  void copy.write();
  await held.reached;
}

describe('the drain sends only what is on disk in the journal', () => {
  it("another copy's batch is sent only after this copy flushed the journal: that copy may die before its fsync", async () => {
    const d = await deployment();
    const [a, b] = [await d.start(), await d.start()];
    await beforeFsync(d, a);
    await b.drain();
    await b.store.catchUp();
    await acknowledged(d, 2);
    // A holds the write lock all along: the flush takes none.
    expect(a.locks.held('write')).toBe('exclusive');
    await a.kill();
    await expectDurable(d);
  });

  it('a copy alone is never flushed for: the journal is fsynced once a batch, as without a drain', async () => {
    const d = await deployment();
    const a = await d.start();
    const fsyncs = () => a.disk.synced.filter((path) => path === d.file).length;
    const startup = fsyncs();
    await a.drain();
    for (let i = 0; i < 5; i += 1) await a.write();
    await acknowledged(d, 6);
    await a.store.flush();
    expect(fsyncs() - startup).toBe(a.store.journalMetrics().flushes);
  });

  it('what is known to be on disk: up to a copy\'s batch once that copy wrote another, not once a third one did; all of it after a flush of this copy\'s', async () => {
    const d = await deployment();
    const [a, b, c] = [await d.start(), await d.start(), await d.start()];
    await a.write();
    const first = a.store.headSeq;
    await a.write();
    await b.store.catchUp();
    expect([b.store.headSeq, b.store.onDiskSeq]).toEqual([first + 1, first]);
    // A dies before its fsync, which leaves the lock to C; C's batch behind it, not fsynced either, proves nothing.
    await beforeFsync(d, a);
    await a.kill();
    await beforeFsync(d, c);
    await b.store.catchUp();
    expect([b.store.headSeq, b.store.onDiskSeq]).toEqual([first + 3, first + 1]);
    await c.kill();
    await b.write();
    expect(b.store.onDiskSeq).toBe(first + 4);
  });

  it('between two flushes it sends what is known, and the rest once a write of its own flushed that', async () => {
    const d = await deployment();
    const [a, b] = [await d.start(), await d.start()];
    await a.write();
    await b.store.catchUp();
    const flush = vi.spyOn(b.store, 'flushRead');
    await b.drain({ flushIntervalMs: 600_000 });
    await acknowledged(d, 2);
    await a.write();
    await a.write();
    // The position's own commit flushed the first of them, or the second one proves it.
    await b.store.catchUp();
    await acknowledged(d, 3);
    await b.write();
    await acknowledged(d, 5);
    expect(flush.mock.calls.length).toBe(1);
  });

  it('a failed flush stops the copy as a failed write does: nothing is sent, and it keeps the write lock', async () => {
    const d = await deployment();
    const [a, b] = [await d.start(), await d.start()];
    await b.drain({ flushIntervalMs: 0 });
    await acknowledged(d, 1);
    // Nothing of B's is queued, so only the failure takes the lock below.
    await b.store.flush();
    await beforeFsync(d, a);
    b.disk.failSync(d.file);
    await b.store.catchUp();
    await vi.waitFor(() => expect(b.store.journalMetrics().state).toBe('failed'), { timeout: 30_000 });
    await a.kill();
    await vi.waitFor(() => expect(b.locks.held('write')).toBe('exclusive'), { timeout: 30_000 });
    await pause(50);
    expect(d.sent.map((r) => r.evidenceSeq)).not.toContain(2);
    expect(await b.write()).toBe(false);
    // Tried again, it would "succeed": the bytes are gone.
    expect((await afterCut(d, d.disk.cut())).head).toBe(1);
  });

  it("the final drain flushes at once and names nothing more in a checkpoint; a flush that hangs ends with the deadline", async () => {
    for (const hangs of [false, true]) {
      const d = await deployment();
      const [a, b] = [await d.start(), await d.start()];
      await a.write();
      await b.store.catchUp();
      const named: number[] = [];
      const checkpoints = { acked: (r: EvidenceRecord) => void named.push(r.evidenceSeq), close: async () => undefined, metrics: () => ({ checkpoints: 0, checkpointFailures: 0, lastCheckpointSeq: null }) };
      const drain = await b.drain({ flushIntervalMs: 600_000, checkpoints });
      await acknowledged(d, 2);
      await beforeFsync(d, a);
      const held = hangs ? b.disk.hold(d.file) : undefined;
      const start = performance.now();
      const done = await drain.finish({ deadline: start + (hangs ? 200 : 60_000) });
      await a.kill();
      expect(done).toEqual({ target: 3, acked: hangs ? 2 : 3 });
      await drain.stop({ deadline: performance.now() + 1_000 });
      expect(Math.max(...named)).toBe(done.acked);
      await expectDurable(d);
      held?.release();
    }
  });

  it("a snapshot's records are sent only once its name is on disk: the copy that compacted may have died before that", async () => {
    const d = await deployment();
    const [a, b] = [await d.start(), await d.start()];
    await a.write();
    await b.drain({ flushIntervalMs: 0 });
    await b.store.catchUp();
    await acknowledged(d, 2);
    const before = statSync(d.file).ino;
    let held = a.disk.hold(d.dir);
    void compact(a).catch(() => undefined);
    for (await held.reached; statSync(d.file).ino === before; await held.reached) {
      const next = a.disk.hold(d.dir);
      held.release();
      held = next;
    }
    await a.kill();
    const naming = b.disk.hold(d.dir);
    await b.store.catchUp();
    await naming.reached;
    await pause(20);
    // The power goes now: the old file is the journal again, and the snapshot's evidence number is used once more.
    expect((await afterCut(d, d.disk.cut())).head).toBe(2);
    await expectDurable(d);
    naming.release();
    await acknowledged(d, 3);
    await expectDurable(d);
  });

  it('a compaction flushes the journal it replaces: its last batch may be of a copy that died before its fsync', async () => {
    const d = await deployment();
    const [a, b] = [await d.start(), await d.start()];
    await beforeFsync(d, a);
    await a.kill();
    expect(await compact(b)).toMatchObject({ done: true, keptFile: true });
    expect([...(await afterCut(d, d.disk.cut())).journal.keys()]).toEqual([1, 2, 3]);
  });

  it('a file replaced while it is flushed is closed after that, and nothing waits for it', async () => {
    const d = await deployment();
    const [a, b] = [await d.start(), await d.start()];
    await a.write();
    await b.store.catchUp();
    const held = b.disk.hold(d.file);
    const flushed = b.store.flushRead();
    await held.reached;
    await compact(a);
    await b.store.catchUp();
    expect(b.store.headSeq).toBe(a.store.headSeq);
    // It was of the old file: it says nothing of the new one, nor does a write to that one of its name.
    held.release();
    await flushed;
    expect(await b.write()).toBe(true);
    expect([b.disk.closedUnderSync, b.store.onDiskSeq < b.store.headSeq, b.store.journalMetrics().state]).toEqual([[], true, 'ok']);
    await b.store.flushRead();
    expect(b.store.onDiskSeq).toBe(b.store.headSeq);
  });

  it('a flush counts for what was read before it began, not for what came meanwhile', async () => {
    const d = await deployment();
    const [a, b] = [await d.start(), await d.start()];
    await a.write();
    await b.store.catchUp();
    const read = b.store.headSeq;
    const held = b.disk.hold(d.file);
    const flushed = b.store.flushRead();
    await held.reached;
    await beforeFsync(d, a);
    await b.store.catchUp();
    held.release();
    await flushed;
    expect([b.store.headSeq, b.store.onDiskSeq]).toEqual([read + 1, read]);
  });
});

/** Numbers in [0, 1) from a seed (mulberry32). */
function randomFrom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** One random life of a deployment, cut at a random moment of it. Resolves with what happened, for the coverage check. */
async function randomLife(seed: number): Promise<Record<string, number>> {
  const random = randomFrom(seed);
  const upTo = (n: number): number => Math.floor(random() * n);
  const d = await deployment();
  const live = [await d.start(), await d.start()];
  cleanups.push(() => Promise.all(live.map((copy) => copy.kill())));
  const timings = { flushIntervalMs: upTo(3) * 4, delayMs: 1, pollMs: 2 };
  let drainer!: Copy;
  /** At most a moment: what waits for a held fsync goes on by itself later. */
  const soon = (work: Promise<unknown>): Promise<unknown> => Promise.race([work.catch(() => undefined), pause(100)]);
  const drainOn = (copy: Copy): Promise<unknown> => soon((drainer = copy).drain(timings));
  await drainOn(live[0]!);
  const did: Record<string, number> = {};
  let held: { release(): void } | undefined;
  let journalFailed = false;
  const pick = (): Copy => live[upTo(live.length)]!;
  const steps: [string, number, () => unknown][] = [
    ['write', 9, () => void pick().write()],
    ['wait', 8, () => pause(upTo(8))],
    ['catchUp', 5, () => soon(drainer.store.catchUp())],
    ['hold', 3, () => (held === undefined ? void (held = pick().disk.hold(d.file)) : undefined)],
    ['release', 2, () => (held?.release(), (held = undefined))],
    ['compact', 2, () => void compact(pick()).catch(() => undefined)],
    ['sinkFails', 1, () => drainer.disk.failSync('.jsonl')],
    ['journalFails', 0.3, () => {
      journalFailed = true;
      pick().disk.failSync(d.file);
    }],
    ['kill', 1.5, async () => {
      // A start after a failed fsync, with no reboot between, reads bytes the disk doesn't have: recovery's matter
      // (ADR-001 §4.5), not the drain's. The copy that failed keeps the write lock here until the power goes.
      if (journalFailed) return;
      const dying = pick();
      await dying.kill();
      live.splice(live.indexOf(dying), 1);
      held?.release();
      held = undefined;
      if (live.length === 0 || random() < 0.5) {
        live.push(await d.start());
      }
      if (dying === drainer) await drainOn(pick());
    }],
    ['handOver', 1, async () => {
      if (live.length < 2) return;
      await drainer.stopDrain();
      await drainOn(live.find((copy) => copy !== drainer)!);
    }],
  ];
  const total = steps.reduce((sum, [, weight]) => sum + weight, 0);
  for (let left = 10 + upTo(25); left > 0; left -= 1) {
    let at = random() * total;
    const [name, , run] = steps.find(([, weight]) => (at -= weight) < 0)!;
    did[name] = (did[name] ?? 0) + 1;
    await run();
  }
  const [image, acked, sent] = [d.disk.cut(), d.acked, [...d.sent]];
  expect(live.flatMap((copy) => copy.disk.closedUnderSync)).toEqual([]);
  await Promise.all(live.map((copy) => copy.kill()));
  await expectDurable(d, image, acked, sent);
  return { ...did, sent: sent.length, acked };
}

describe('after a power cut at any moment', () => {
  const CASES = Number(process.env['MCPACK_DURABLE_CASES'] ?? 1_000);
  const FIRST = Number(process.env['MCPACK_DURABLE_SEED'] ?? 1);
  it(`${CASES} random lives of a deployment: nothing sent is ahead of the journal, nothing acknowledged is missing`, { timeout: 600_000 }, async () => {
    const all: Record<string, number> = {};
    for (let seed = FIRST; seed < FIRST + CASES; seed += 20) {
      const seeds = Array.from({ length: Math.min(20, FIRST + CASES - seed) }, (_, i) => seed + i);
      const lives = await Promise.allSettled(seeds.map((s) => randomLife(s)));
      expect(lives.flatMap((life, i) => (life.status === 'rejected' ? [`seed ${seeds[i]}: ${String(life.reason)}`] : []))).toEqual([]);
      for (const life of lives) for (const [name, n] of Object.entries(life.status === 'fulfilled' ? life.value : {})) all[name] = (all[name] ?? 0) + n;
    }
    if (process.env['MCPACK_DURABLE_CASES'] !== undefined) console.log(JSON.stringify(all));
    if (CASES >= 1_000) expect(all).toMatchObject({ kill: expect.any(Number), compact: expect.any(Number), sinkFails: expect.any(Number), handOver: expect.any(Number) });
    expect(all['acked']).toBeGreaterThan(CASES);
  });
});

/** The sink alone, over its own model. */
async function sinkAlone(): Promise<{ readonly dir: string; readonly disk: PowerCut; readonly view: DiskView; readonly sink: EvidenceSink; again(io?: FileSinkIo): EvidenceSink }> {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'mcpack-durable-sink-')));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'sink');
  mkdirSync(dir, { mode: 0o700 });
  const disk = new PowerCut([dir]);
  const view = disk.view();
  const again = (io = view.io): EvidenceSink => {
    const sink = createFileEvidenceSink({ dir }, io);
    cleanups.push(() => sink.close());
    return sink;
  };
  return { dir, disk, view, sink: again(), again };
}
const span = (from: number, to: number): EvidenceRecord[] =>
  Array.from({ length: to - from + 1 }, (_, i) => ({ evidenceSeq: from + i, hash: `h${from + i}`, evidencePrev: `h${from + i - 1}`, pad: 'p'.repeat(200) }) as unknown as EvidenceRecord);
const onDisk = (disk: PowerCut, dir: string): number[] => [...disk.cut().get(dir)!].sort().flatMap(([, bytes]) => linesOf(bytes)).map((r) => r.evidenceSeq);
const inFiles = (dir: string): number[] => readdirSync(dir).filter((name) => name.startsWith('evidence-')).sort().flatMap((name) => linesOf(readFileSync(join(dir, name)))).map((r) => r.evidenceSeq);

describe('the file sink acknowledges only what it flushed', () => {
  it('a write whose fsync failed is written and flushed again before the retry is acknowledged', async () => {
    const { dir, disk, view, sink } = await sinkAlone();
    await sink.write(span(1, 3), signal());
    view.failSync('.jsonl');
    await expect(sink.write(span(4, 6), signal())).rejects.toThrow('EIO');
    expect(onDisk(disk, dir)).toEqual([1, 2, 3]);
    expect(await sink.write(span(4, 6), signal())).toEqual({ ackedThroughSeq: 6 });
    expect(onDisk(disk, dir)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('an append that was flushed says nothing of the lines before it: a replay of those is flushed too', async () => {
    const { dir, disk, view, sink, again } = await sinkAlone();
    view.failSync('.jsonl');
    await expect(sink.write(span(1, 3), signal())).rejects.toThrow('EIO');
    const next = again(disk.view().io);
    await next.write(span(4, 6), signal());
    // The first of them shares a line with the bytes the disk lost.
    expect(onDisk(disk, dir)).toEqual([5, 6]);
    expect(await next.write(span(1, 6), signal())).toEqual({ ackedThroughSeq: 6 });
    expect(onDisk(disk, dir)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('a replay whose own flush fails is not acknowledged; the next one is; the one after costs no fsync', async () => {
    const { dir, disk, view, sink } = await sinkAlone();
    for (let i = 0; i < 3; i += 1) {
      view.failSync('.jsonl');
      await expect(sink.write(span(1, 3), signal())).rejects.toThrow('EIO');
    }
    expect(onDisk(disk, dir)).toEqual([]);
    expect(await sink.write(span(1, 3), signal())).toEqual({ ackedThroughSeq: 3 });
    expect(onDisk(disk, dir)).toEqual([1, 2, 3]);
    const synced = view.synced.length;
    expect(await sink.write(span(2, 3), signal())).toEqual({ ackedThroughSeq: 3 });
    expect(view.synced.length).toBe(synced);
  });

  it('what a process that died left is flushed with its name by the next one: whole lines, or a file with none yet', async () => {
    for (const lines of [true, false]) {
      const { dir, disk, view, again } = await sinkAlone();
      const handle = await view.io.open(join(dir, evidenceFileName(1)), 'a', 0o600);
      if (lines) await handle.write(span(1, 3).map((r) => `${JSON.stringify(r)}\n`).join(''));
      await handle.close();
      await view.kill();
      expect([readdirSync(dir).length, disk.cut().get(dir)!.size]).toEqual([1, 0]);
      expect(await again(disk.view().io).write(span(1, 3), signal())).toEqual({ ackedThroughSeq: 3 });
      expect(onDisk(disk, dir)).toEqual([1, 2, 3]);
    }
  });

  it('a checkpoint whose fsync failed is flushed before the retry is answered', async () => {
    const { dir, disk, view, sink } = await sinkAlone();
    const setting = { alg: 'sha384', contentKeyId: 'k1', principalKeyId: 'p1' } as const;
    const cp: Checkpoint = { v: 0, deployment: 'd', seq: 1, head: POLICY, evidenceSeq: 1, evidenceHead: POLICY, policyHash: POLICY, setting, ts: T0, prev: null };
    view.failSync(CHECKPOINTS_FILE);
    await expect(sink.checkpoints!.append(cp, signal())).rejects.toThrow('EIO');
    expect(await sink.checkpoints!.append(cp, signal())).toEqual({ ok: true });
    expect(disk.cut().get(dir)!.get(CHECKPOINTS_FILE)?.toString('utf8')).toBe(readFileSync(join(dir, CHECKPOINTS_FILE), 'utf8'));
  });

  it('records whose file is moved away while they are flushed are not acknowledged', async () => {
    const { dir, view, sink } = await sinkAlone();
    await sink.write(span(1, 3), signal());
    const held = view.hold('.jsonl');
    const writing = sink.write(span(4, 6), signal());
    await held.reached;
    renameSync(join(dir, readdirSync(dir)[0]!), `${dir}.archived`);
    held.release();
    await expect(writing).rejects.toThrow('was moved or replaced');
    expect(await sink.write(span(4, 6), signal())).toEqual({ ackedThroughSeq: 6 });
    expect(inFiles(dir)).toEqual([4, 5, 6]);
  });

  it('new records go to the file the directory has, when the newest file is replaced while a replay is read', async () => {
    const { dir, view, sink, again } = await sinkAlone();
    await sink.write(span(1, 10), signal());
    const name = readdirSync(dir)[0]!;
    linkSync(join(dir, name), `${dir}.old`);
    let armed = true;
    const swapping = again({
      ...view.io,
      open: async (path, flags, mode) => {
        if (armed && flags === 'r') {
          armed = false;
          copyFileSync(join(dir, name), join(dir, 'copy'));
          renameSync(join(dir, 'copy'), join(dir, name));
        }
        return view.io.open(path, flags, mode);
      },
    });
    const through = await swapping.write(span(8, 14), signal()).then((a) => a.ackedThroughSeq, () => 0);
    expect(armed).toBe(false);
    expect(inFiles(dir).at(-1)).toBeGreaterThanOrEqual(through);
    expect(await swapping.write(span(8, 14), signal())).toEqual({ ackedThroughSeq: 14 });
    expect(inFiles(dir)).toEqual(span(1, 14).map((r) => r.evidenceSeq));
    // Nothing went to the file that was taken away.
    expect(linesOf(readFileSync(`${dir}.old`)).map((r) => r.evidenceSeq)).toEqual(span(1, 10).map((r) => r.evidenceSeq));
  });
});
