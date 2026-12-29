/**
 * Evidence is acknowledged only when it is on disk on both sides (Phase 22): the drain sends no record the journal may
 * still lose, and the file sink acknowledges none its own files may still lose. The disk is the model of
 * `support/power-cut.ts`, which drops what wasn't fsynced; every copy here is one view of it.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, closeSync, copyFileSync, existsSync, fstatSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { mkdtemp } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalise } from '../src/canonical.js';
import { EvidenceBuffer } from '../src/evidence/buffer.js';
import { createEvidenceDrain, readPosition, SINK_POSITION_KEY } from '../src/evidence/drain.js';
import type { DrainOptions, EvidenceDrain } from '../src/evidence/drain.js';
import { checkpointDigest, parseCheckpointsFile } from '../src/evidence/checkpoint.js';
import { readFileSinkRecords } from '../src/evidence/file-sink-reader.js';
import { CHECKPOINTS_FILE, createFileEvidenceSink, evidenceFileName, fileSinkReopen, NODE_IO, onCheckpointDoubt } from '../src/evidence/file-sink.js';
import type { FileSinkIo } from '../src/evidence/file-sink.js';
import type { Checkpoint, CheckpointStore, EvidenceSink } from '../src/evidence/sink.js';
import { KEPT_FILE } from '../src/journal/compaction.js';
import { prepareJournalDir } from '../src/journal/dir.js';
import { createFileStateStore, JOURNAL_FILE } from '../src/journal/file-store.js';
import type { FileStateStore } from '../src/journal/file-store.js';
import { createFileOps, nodeRawFs } from '../src/journal/fileops.js';
import type { RawFs } from '../src/journal/fileops.js';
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
  start(over?: Partial<RawFs>): Promise<Copy>;
}

async function deployment(maxFileBytes?: number): Promise<Deployment> {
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
    async start(over = {}) {
      const view = disk.view();
      const locks = locksOf(view);
      const logs: string[] = [];
      const store = createFileStateStore({
        dir,
        fileOps: createFileOps({ ...view.raw, ...over }),
        locks,
        setting: { alg: 'sha384', contentKeyId: 'k1', principalKeyId: 'p1' },
        identity: { generation: 1, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode: 'enforce' },
        policyHash: POLICY,
        idleFlushMs: 1,
        log: (line) => logs.push(line),
      });
      await store.open();
      let dead = false;
      const file = createFileEvidenceSink({ dir: sinkDir, ...(maxFileBytes === undefined ? {} : { maxFileBytes }) }, view.io);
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
          await view.ended;
        },
      };
      // However it ended.
      void view.ended.then(() => {
        dead = true;
        locks.close();
        void drain?.stop({ deadline: performance.now() });
      });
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
/** A file the sink copies the newest one to. */
const COPY = /\/copy-[0-9a-f]{12}\.tmp$/;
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

  it("the drain's flush beside a commit's: both hear of an error, for each has a descriptor of its own", async () => {
    const d = await deployment();
    const a = await d.start();
    const held = a.disk.hold(d.file);
    const writing = a.write();
    await held.reached;
    const flushing = a.store.flushRead().then(() => 'flushed', () => 'failed');
    await vi.waitFor(() => expect(held.waiting).toBe(2));
    a.disk.failSync(d.file);
    held.release();
    expect([await writing, await flushing, a.store.journalMetrics().state]).toEqual([false, 'failed', 'failed']);
  });

  it("two flushes for the drain never run at once, and one of another file than the copy follows says nothing", async () => {
    const d = await deployment();
    const a = await d.start();
    copyFileSync(d.file, `${d.file}.other`);
    const b = await d.start({ open: (path, flags, mode) => nodeRawFs.open(path === d.file && flags === 'r' ? `${path}.other` : path, flags, mode), close: nodeRawFs.close, read: nodeRawFs.read, write: nodeRawFs.write, fsync: nodeRawFs.fsync });
    await a.write();
    await b.store.catchUp();
    await b.store.flushRead();
    expect(b.store.onDiskSeq).toBeLessThan(b.store.headSeq);
    const held = a.disk.hold(d.file);
    const flushes = [a.store.flushRead(), a.store.flushRead()];
    await held.reached;
    await pause(20);
    expect(held.waiting).toBe(1);
    held.release();
    await Promise.all(flushes);
  });

  it('neither the final drain, the stop nor the loss of the duty waits for a flush that began before and hangs', async () => {
    const ends: ((drain: EvidenceDrain) => Promise<unknown>)[] = [
      (drain) => drain.finish({ deadline: performance.now() + 100 }),
      (drain) => drain.stop().then(() => drain.quiet()),
      (drain) => drain.dutyStopped(),
    ];
    for (const end of ends) {
      const d = await deployment();
      const [a, b] = [await d.start(), await d.start()];
      const drain = await b.drain({ flushIntervalMs: 0 });
      await acknowledged(d, 1);
      await beforeFsync(d, a);
      const held = b.disk.hold(d.file);
      await b.store.catchUp();
      await held.reached;
      expect(await Promise.race([end(drain).then(() => 'ended'), pause(20_000)])).toBe('ended');
      expect(d.sent.map((r) => r.evidenceSeq)).toEqual([1]);
      held.release();
    }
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
  const d = await deployment(random() < 0.5 ? 500 + upTo(2_000) : undefined);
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
    // The file's fsync, a copy's or the directory's; more than one fails what takes the batch back too.
    ['sinkFails', 2, () => {
      for (let n = 1 + upTo(3); n > 0; n -= 1) drainer.disk.failSync(['.jsonl', '.jsonl', COPY, d.sinkDir][upTo(4)]!);
    }],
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
  // One life in four ends with the case that has a file copied: the sink's process dies of a failed fsync, another goes on.
  if (seed % 4 === 0 && !journalFailed) {
    held?.release();
    if (live.length === 0) live.push(await d.start());
    if (!live.includes(drainer)) await drainOn(live[0]!);
    drainer.disk.failSync('.jsonl', true);
    const writer = await d.start();
    await writer.write();
    await drainer.store.catchUp();
    await drainer.disk.ended;
    live.splice(live.indexOf(drainer), 1, writer);
    const { target, acked } = await (await writer.drain(timings)).finish({ deadline: performance.now() + 60_000 });
    expect(acked).toBe(target);
    did['recovered'] = 1;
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
    // Counts of steps, which the seeds alone decide. How much was acknowledged depends on the machine, except where a life waits for it.
    if (CASES >= 1_000) for (const step of ['kill', 'compact', 'sinkFails', 'handOver']) expect(all[step]).toBeGreaterThan(100);
    if (CASES >= 1_000) expect(all['recovered']).toBeGreaterThan(CASES / 10);
  });
});

/** The sink alone, over its own model. */
async function sinkAlone(): Promise<{ readonly dir: string; readonly disk: PowerCut; readonly view: DiskView; readonly sink: EvidenceSink; again(io?: FileSinkIo, maxFileBytes?: number): EvidenceSink }> {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'mcpack-durable-sink-')));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'sink');
  mkdirSync(dir, { mode: 0o700 });
  const disk = new PowerCut([dir]);
  const view = disk.view();
  const again = (io = view.io, maxFileBytes?: number): EvidenceSink => {
    const sink = createFileEvidenceSink({ dir, ...(maxFileBytes === undefined ? {} : { maxFileBytes }) }, io);
    cleanups.push(() => sink.close());
    return sink;
  };
  return { dir, disk, view, sink: again(), again };
}
const span = (from: number, to: number): EvidenceRecord[] =>
  Array.from({ length: to - from + 1 }, (_, i) => ({ evidenceSeq: from + i, hash: `h${from + i}`, evidencePrev: `h${from + i - 1}`, pad: 'p'.repeat(200) }) as unknown as EvidenceRecord);
const onDisk = (disk: PowerCut, dir: string): number[] => [...disk.cut().get(dir)!].sort().flatMap(([, bytes]) => linesOf(bytes)).map((r) => r.evidenceSeq);
const inFiles = (dir: string): number[] => readdirSync(dir).filter((name) => name.startsWith('evidence-')).sort().flatMap((name) => linesOf(readFileSync(join(dir, name)))).map((r) => r.evidenceSeq);

/** Longer than the clock of change times stands still: some kernels move it only every few milliseconds. */
const tick = (): Promise<void> => pause(30);
const numbers = (from: number, to: number): number[] => span(from, to).map((r) => r.evidenceSeq);
const contents = (dir: string): Record<string, string> => Object.fromEntries(readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), 'utf8')]));
/** `io`, each file it opens passed through `change`. */
const changing = (io: FileSinkIo, change: (handle: FileHandle, path: string, flags: string) => Partial<Record<keyof FileHandle, unknown>> | undefined | Promise<undefined>): FileSinkIo => ({
  ...io,
  open: async (path, flags, mode) => {
    const handle = await io.open(path, flags, mode);
    const seam = (await change(handle, path, flags)) ?? {};
    return new Proxy(handle, { get: (target, name) => seam[name as keyof FileHandle] ?? Reflect.get(target, name, target) });
  },
});

/** `io` with every call, its handles' too, through `around`: the call's name, the call itself, and the path (of a rename, the new one). */
const everyCall = (io: FileSinkIo, around: (name: string, run: () => Promise<unknown>, path: string) => Promise<unknown>): FileSinkIo => ({
  mkdir: (path, options) => around('mkdir', () => io.mkdir(path, options), path),
  readdir: (path) => around('readdir', () => io.readdir(path), path) as Promise<string[]>,
  rename: (from, to) => around('rename', () => io.rename!(from, to), to) as Promise<void>,
  unlink: (path) => around('unlink', () => io.unlink!(path), path) as Promise<void>,
  open: async (path, flags, mode) => {
    const handle = (await around(`open ${flags}`, () => io.open(path, flags, mode), path)) as FileHandle;
    return new Proxy(handle, {
      get: (target, name) => {
        const real: unknown = Reflect.get(target, name, target);
        if (typeof real !== 'function') return real;
        return (...args: unknown[]) => around(String(name), async () => (real as (...rest: unknown[]) => unknown).apply(target, args), path);
      },
    });
  },
});

describe('the file sink acknowledges only what it flushed', () => {
  it('a batch that fails is taken back, from every file it went to; sent again, it goes to new blocks', async () => {
    const [one, three, five] = [1, 3, 5].map(evidenceFileName);
    // Two records a file, or all in one; '' is the directory.
    for (const [failing, maxFileBytes] of [[one, undefined], [three, 700], [five, 700], ['', 700]] as const) {
      const { dir, disk, view, again } = await sinkAlone();
      const sink = again(view.io, maxFileBytes);
      await sink.write(span(1, 3), signal());
      const before = contents(dir);
      view.failSync(failing === '' ? dir : failing!);
      await expect(sink.write(span(4, 9), signal())).rejects.toThrow('EIO');
      expect(contents(dir)).toEqual(before);
      expect(await sink.write(span(4, 9), signal())).toEqual({ ackedThroughSeq: 9 });
      expect([onDisk(disk, dir), inFiles(dir)]).toEqual([numbers(1, 9), numbers(1, 9)]);
    }
  });

  it('the power may go at any flush while a batch is taken back: no file is left behind a gap', async () => {
    for (const flushes of [0, 1, 2]) {
      const { dir, disk, view, again } = await sinkAlone();
      let armed = false;
      let after = -1;
      const sink = again(
        changing(view.io, (handle, path) => ({
          sync: async () => {
            if (armed && after < 0 && path === dir) {
              // Another process flushes the directory just before: the new files' names are on disk.
              const names = await disk.view().io.open(dir, 'r');
              await names.sync();
              view.failSync(dir);
            }
            if (armed && (path === dir || after >= 0) && after++ === flushes) void view.kill();
            return handle.sync();
          },
        })),
        700,
      );
      await sink.write(span(1, 3), signal());
      armed = true;
      await expect(sink.write(span(4, 9), signal())).rejects.toThrow();
      const to = PowerCut.restore(disk.cut(), dir, `${dir}-after`);
      const next = createFileEvidenceSink({ dir: to, maxFileBytes: 700 }, new PowerCut([to]).view().io);
      expect(await next.write(span(4, 9), signal())).toEqual({ ackedThroughSeq: 9 });
      expect(inFiles(to)).toEqual(numbers(1, 9));
      await next.close?.();
    }
  });

  it('a file that a batch created goes again, at whatever call before its first line that failed', async () => {
    for (const step of ['open', 'first fstat', 'mode', 'second fstat'] as const) {
      for (const [held, unlinkFails] of [[0, false], [3, false], [3, true]] as const) {
        const { dir, disk, view, again } = await sinkAlone();
        const created = evidenceFileName(held === 0 ? 1 : 5);
        let armed = false;
        let failing = unlinkFails;
        const io = changing(view.io, (handle, path) => {
          if (!armed || !path.endsWith(created)) return undefined;
          armed = false;
          const eio = (): Promise<never> => Promise.reject(new Error('EIO'));
          if (step === 'open') return handle.close().then(eio);
          let calls = 0;
          return {
            stat: async (options?: { bigint: true }) => {
              calls += 1;
              if (calls === (step === 'second fstat' ? 2 : 1) && step !== 'mode') return eio();
              const stats = await handle.stat(options);
              return step === 'mode' && calls === 1 ? Object.assign(stats, { mode: 0o100644 }) : stats;
            },
          };
        });
        const sink = again({ ...io, unlink: (path) => (failing ? ((failing = false), Promise.reject(new Error('EIO'))) : view.io.unlink!(path)) }, 700);
        if (held > 0) await sink.write(span(1, held), signal());
        const before = contents(dir);
        armed = true;
        await expect(sink.write(span(held + 1, 9), signal())).rejects.toThrow(step === 'mode' ? 'is readable or writable by group or others' : 'EIO');
        expect(armed).toBe(false);
        // Without a descriptor nothing says whose the file is: it stays, and so do the lines before it.
        if (step === 'open') expect(inFiles(dir)).toEqual(held === 0 ? [] : numbers(1, 4));
        else if (!unlinkFails) expect(contents(dir)).toEqual(before);
        expect(await sink.write(span(held + 1, 9), signal())).toEqual({ ackedThroughSeq: 9 });
        expect([onDisk(disk, dir), inFiles(dir)]).toEqual([numbers(1, 9), numbers(1, 9)]);
      }
    }
  });

  it("a failed batch not taken back yet: the file that another process made under its file's name stays, whatever its inode number", async () => {
    const { dir, disk, view, again } = await sinkAlone();
    const file = join(dir, evidenceFileName(5));
    let open = 0;
    const counting = changing(view.io, (handle, path) => (path !== file ? undefined : ((open += 1), { close: () => ((open -= 1), handle.close()) })));
    const sink = again(counting, 700);
    await sink.write(span(1, 4), signal());
    view.failSync(file);
    view.failSync(dir);
    await expect(sink.write(span(5, 6), signal())).rejects.toThrow('EIO');
    // Removed, but not known to be; while it is open, no other file gets its number (on ext4 the next one would).
    expect([inFiles(dir), open]).toEqual([numbers(1, 4), 1]);
    expect(await again(disk.view().io, 700).write(span(5, 6), signal())).toEqual({ ackedThroughSeq: 6 });
    expect(await sink.write(span(7, 8), signal())).toEqual({ ackedThroughSeq: 8 });
    await sink.close();
    expect([onDisk(disk, dir), inFiles(dir), open]).toEqual([numbers(1, 8), numbers(1, 8), 0]);
  });

  it('a file under a created file\'s name is removed only when it is that one, as it was written', async () => {
    // By another process or by hand: before it is there, while it is flushed, and right before it would be removed.
    for (const what of ['put there before', 'appended to', 'moved away and copied back', 'replaced'] as const) {
      const { dir, view, again } = await sinkAlone();
      const file = join(dir, evidenceFileName(5));
      let looks = 0;
      const act = (): void => {
        if (what === 'appended to') return appendFileSync(file, `${JSON.stringify(span(7, 7)[0])}\n`);
        if (what === 'moved away and copied back') renameSync(file, `${dir}.away`);
        writeFileSync(`${dir}.theirs`, span(5, what === 'put there before' ? 5 : 6).map((r) => `${JSON.stringify(r)}\n`).join(''), { mode: 0o600 });
        renameSync(`${dir}.theirs`, file);
      };
      let left = 1;
      const once = (): void => void (left-- > 0 && act());
      // The third look at it is the one before it is removed.
      const io = changing(view.io, (handle, path) => (what !== 'replaced' || path !== file ? undefined : { stat: (options?: { bigint: true }) => ((looks += 1) === 3 && once(), handle.stat(options)) }));
      const sink = again({ ...io, open: (path, flags, mode) => (what === 'put there before' && path === file && once(), io.open(path, flags, mode)) }, 700);
      await sink.write(span(1, 3), signal());
      const flush = view.hold(file);
      if (what !== 'put there before') view.failSync(file);
      const writing = sink.write(span(4, 6), signal());
      if (what !== 'put there before') await flush.reached;
      if (what === 'appended to' || what === 'moved away and copied back') once();
      flush.release();
      await expect(writing).rejects.toThrow(what === 'put there before' ? 'EEXIST' : 'EIO');
      expect([left, inFiles(dir)]).toEqual([0, numbers(1, { 'put there before': 5, 'appended to': 7, 'moved away and copied back': 6, replaced: 6 }[what])]);
      expect(await sink.write(span(4, 7), signal())).toEqual({ ackedThroughSeq: 7 });
      expect(inFiles(dir)).toEqual(numbers(1, 7));
    }
  });

  it('a sink that is reopened or closed forgets the failed batch, and touches nothing; what is left counts as of an unknown past', async () => {
    for (const how of ['reopen', 'close'] as const) {
      // What stays: the lines in the file before, those and the created files, or the start of a line, so that the batch is no replay.
      for (const left of ['lines', 'files', 'torn'] as const) {
        const { dir, disk, view, again } = await sinkAlone();
        let failing = false;
        const touched: string[] = [];
        const touch = (what: string): void => {
          touched.push(what);
          if (failing) throw new Error('EIO');
        };
        const io = changing(view.io, (handle, path) => ({
          truncate: async (length: number) => (touch('cut'), handle.truncate(length)),
          write: async (data: string) => {
            if (!failing || !path.endsWith(evidenceFileName(left === 'torn' ? 3 : 7))) return handle.write(data);
            if (left === 'torn' && typeof data === 'string') return handle.write(data.slice(0, 20));
            throw new Error('ENOSPC');
          },
        }));
        const sink = again({ ...io, unlink: async (path) => (left === 'files' && touch('remove'), view.io.unlink!(path)) }, 700);
        await sink.write(span(1, 3), signal());
        failing = true;
        await expect(sink.write(span(4, 9), signal())).rejects.toThrow('ENOSPC');
        failing = false;
        expect([touched.length, inFiles(dir)]).toEqual([1, numbers(1, left === 'lines' ? 4 : left === 'files' ? 6 : 3)]);
        touched.length = 0;
        await (how === 'reopen' ? fileSinkReopen(sink)!() : sink.close());
        expect(touched).toEqual([]);
        const next = how === 'reopen' ? sink : again(disk.view().io, 700);
        expect(await next.write(span(4, 9), signal())).toEqual({ ackedThroughSeq: 9 });
        // The one cut then is that of a torn line, at the open.
        expect(touched).toEqual(how === 'reopen' && left === 'torn' ? ['cut'] : []);
        expect([onDisk(disk, dir), inFiles(dir)]).toEqual([numbers(1, 9), numbers(1, 9)]);
      }
    }
  });

  it('once the drain gave the write up, nothing is removed or cut before the next one: another copy may have the lock by then', async () => {
    for (const from of [1, 3]) {
      const { dir, disk, view, again } = await sinkAlone();
      const sink = again(view.io, 700);
      if (from > 1) await sink.write(span(1, from - 1), signal());
      if (from > 1) await sink.write(span(from, from), signal());
      const first = from > 1 ? from + 1 : from;
      const held = view.hold('.jsonl');
      const drain = new AbortController();
      view.failSync('.jsonl');
      const writing = sink.write(span(first, first), drain.signal);
      await held.reached;
      drain.abort(new Error('gave up'));
      held.release();
      await expect(writing).rejects.toThrow('EIO');
      expect(inFiles(dir)).toEqual(numbers(1, first));
      expect(await sink.write(span(first, 6), signal())).toEqual({ ackedThroughSeq: 6 });
      expect([onDisk(disk, dir), inFiles(dir)]).toEqual([numbers(1, 6), numbers(1, 6)]);
    }
    // A torn line that an open finds: the same.
    const { dir, disk, again } = await sinkAlone();
    const file = join(dir, evidenceFileName(1));
    writeFileSync(file, '{"evidenceSeq":1,"ha', { mode: 0o600 });
    const drain = new AbortController();
    const io = changing(disk.view().io, (handle, _, flags) => (flags !== 'r+' ? undefined : { stat: (options?: { bigint: true }) => (drain.abort(new Error('gave up')), handle.stat(options)) }));
    await expect(again(io).write(span(1, 1), drain.signal)).rejects.toThrow('gave up');
    expect(readFileSync(file, 'utf8')).toBe('{"evidenceSeq":1,"ha');
  });

  it('while a failed batch is not taken back, nothing is read, skipped or acknowledged', async () => {
    const { dir, disk, view, again } = await sinkAlone();
    const opened: string[] = [];
    const sink = again({ ...view.io, open: (path, flags, mode) => (opened.push(path), view.io.open(path, flags, mode)) });
    await sink.write(span(1, 3), signal());
    // The batch's own, the one that takes it back, and that one tried again.
    for (let i = 0; i < 3; i += 1) view.failSync('.jsonl');
    await expect(sink.write(span(4, 6), signal())).rejects.toThrow('EIO');
    opened.length = 0;
    await expect(sink.write(span(2, 3), signal())).rejects.toThrow('EIO');
    expect(opened).toEqual([]);
    expect(await sink.write(span(4, 6), signal())).toEqual({ ackedThroughSeq: 6 });
    expect(onDisk(disk, dir)).toEqual(numbers(1, 6));
  });

  it("lines behind which another process wrote are not cut: a replay of them is acknowledged from a copy", async () => {
    const { dir, disk, view, sink } = await sinkAlone();
    await sink.write(span(1, 3), signal());
    const held = view.hold('.jsonl');
    view.failSync('.jsonl');
    const writing = sink.write(span(4, 6), signal());
    await held.reached;
    appendFileSync(join(dir, evidenceFileName(1)), `${JSON.stringify(span(7, 7)[0])}
`);
    held.release();
    await expect(writing).rejects.toThrow('EIO');
    expect(inFiles(dir)).toEqual(numbers(1, 7));
    expect(await sink.write(span(4, 8), signal())).toEqual({ ackedThroughSeq: 8 });
    expect([onDisk(disk, dir), inFiles(dir)]).toEqual([numbers(1, 8), numbers(1, 8)]);
  });

  it('a replay found in the file of a process that died is acknowledged from a copy, made once: its fsync may have failed', async () => {
    const { dir, disk, view, sink, again } = await sinkAlone();
    const file = join(dir, evidenceFileName(1));
    await sink.write(span(1, 3), signal());
    view.failSync('.jsonl', true);
    await expect(sink.write(span(4, 6), signal())).rejects.toThrow();
    expect([inFiles(dir), onDisk(disk, dir)]).toEqual([numbers(1, 6), numbers(1, 3)]);
    // Held open: a filesystem may give a freed inode number to the next file at once.
    const old = openSync(file, 'r');
    cleanups.push(() => closeSync(old));
    const view2 = disk.view();
    const next = again(view2.io);
    // The copy's own fsync, then the directory's.
    for (const failing of [COPY, dir]) {
      view2.failSync(failing);
      await expect(next.write(span(4, 8), signal())).rejects.toThrow('EIO');
      expect(readdirSync(dir)).toEqual([evidenceFileName(1)]);
    }
    expect(await next.write(span(4, 8), signal())).toEqual({ ackedThroughSeq: 8 });
    expect([onDisk(disk, dir), inFiles(dir)]).toEqual([numbers(1, 8), numbers(1, 8)]);
    expect([statSync(file).mode & 0o777, statSync(file).ino === fstatSync(old).ino]).toEqual([0o600, false]);
    const synced = view2.synced.length;
    expect(await next.write(span(1, 8), signal())).toEqual({ ackedThroughSeq: 8 });
    expect(view2.synced.length).toBe(synced);
  });

  it('a copy that has not all the records found, or that the disk has no room for, takes no place; the batch is tried again', async () => {
    const { dir, view, sink, again } = await sinkAlone();
    await sink.write(span(1, 5), signal());
    const before = contents(dir);
    let fault: 'dropped' | 'full' | undefined;
    // The kernel dropped a record after it was compared: the file reads as zeros there from now on.
    const next = again(
      changing(view.io, (handle, path, flags) => {
        if (fault === 'full' && flags === 'ax') return { write: () => Promise.reject(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })) };
        if (fault !== 'dropped' || flags !== 'ax') return undefined;
        return { write: (bytes: Uint8Array, offset: number, length: number) => handle.write(Buffer.from(bytes).fill(0, 900, 920), offset, length) };
      }),
    );
    for (const [now, message] of [['dropped', 'changed while the sink copied it'], ['full', 'ENOSPC']] as const) {
      fault = now;
      await expect(next.write(span(3, 7), signal())).rejects.toThrow(message);
      expect(contents(dir)).toEqual(before);
    }
    fault = undefined;
    expect(await next.write(span(3, 7), signal())).toEqual({ ackedThroughSeq: 7 });
    expect(inFiles(dir)).toEqual(numbers(1, 7));
  });

  it('a copy that takes longer than the call has goes on at the next one', async () => {
    const { dir, disk, sink, again } = await sinkAlone();
    // 2.7 MB: a copy reads and writes 1 MiB at a time.
    const large = span(1, 45).map((r) => ({ ...r, pad: 'p'.repeat(60_000) }));
    await sink.write(large, signal());
    const { size } = statSync(join(dir, evidenceFileName(1)));
    let copied = 0;
    let timeout = new AbortController();
    const next = again(
      changing(disk.view().io, (handle, _, flags) =>
        flags !== 'ax' ? undefined : {
          write: async (bytes: Uint8Array, offset: number, length: number) => {
            copied += length;
            timeout.abort(new Error('timed out'));
            return handle.write(bytes, offset, length);
          },
        }),
    );
    for (let i = 0; i < 3; i += 1) {
      await expect(next.write(large.slice(40), timeout.signal)).rejects.toThrow('timed out');
      timeout = new AbortController();
    }
    expect(await next.write(large.slice(40), signal())).toEqual({ ackedThroughSeq: 45 });
    expect([copied, readdirSync(dir), onDisk(disk, dir)]).toEqual([size, [evidenceFileName(1)], numbers(1, 45)]);
  });

  it('a copy goes on only of the same file, untouched: edited in place, or replaced under the same inode number', async (test) => {
    for (const how of ['edited', 'replaced'] as const) {
      const { dir, disk, sink, again } = await sinkAlone();
      const file = join(dir, evidenceFileName(1));
      const lines = (mark: string) => span(1, 45).map((r) => ({ ...r, pad: mark.repeat(60_000) }));
      await sink.write(lines('a'), signal());
      await sink.close();
      const timeout = new AbortController();
      const io = changing(disk.view().io, (handle, _, flags) =>
        flags !== 'ax' ? undefined : { write: (bytes: Uint8Array, offset: number, length: number) => (timeout.abort(new Error('timed out')), handle.write(bytes, offset, length)) });
      const next = again(io);
      await expect(next.write(lines('a').slice(44), timeout.signal)).rejects.toThrow('timed out');
      const theirs = lines('b').map((r) => `${JSON.stringify(r)}\n`).join('');
      const { ino } = statSync(file);
      await tick();
      if (how === 'replaced') unlinkSync(file);
      writeFileSync(file, theirs, { mode: 0o600 });
      if (statSync(file).ino !== ino) return test.skip('this file system gives no inode number out again at once');
      expect(await next.write(lines('a').slice(44), signal())).toEqual({ ackedThroughSeq: 45 });
      expect(readFileSync(file, 'utf8') === theirs).toBe(true);
    }
  });

  it('a copy takes no place once another process wrote to the file, somebody edited it, or the drain gave the write up', async () => {
    for (const what of ['wrote', 'edited', 'gave up'] as const) {
      const { dir, disk, sink, again } = await sinkAlone();
      const file = join(dir, evidenceFileName(1));
      await sink.write(span(1, 3), signal());
      const { ino } = statSync(file);
      const view = disk.view();
      const held = view.hold('.tmp');
      const drain = new AbortController();
      const writing = again(view.io).write(span(2, 3), drain.signal);
      await held.reached;
      await tick();
      if (what === 'wrote') appendFileSync(file, `${JSON.stringify(span(4, 4)[0])}\n`);
      else if (what === 'edited') writeFileSync(file, readFileSync(file, 'utf8').replaceAll('p', 'q'));
      else drain.abort(new Error('gave up'));
      const now = readFileSync(file, 'utf8');
      held.release();
      await expect(writing).rejects.toThrow(what === 'gave up' ? 'gave up' : 'was moved or replaced');
      expect([statSync(file).ino, readFileSync(file, 'utf8') === now]).toEqual([ino, true]);
    }
  });

  it('a copy that a crash left is no evidence, and is removed at the next open', async () => {
    const { dir, disk, sink, again } = await sinkAlone();
    await sink.write(span(1, 3), signal());
    const dying = disk.view();
    dying.failSync(COPY, true);
    await expect(again(dying.io).write(span(2, 3), signal())).rejects.toThrow();
    expect(readdirSync(dir).map((name) => COPY.test(`/${name}`)).sort()).toEqual([false, true]);
    expect((await readFileSinkRecords(dir)).length).toBe(3);
    expect(await again(disk.view().io).write(span(4, 4), signal())).toEqual({ ackedThroughSeq: 4 });
    expect(readdirSync(dir)).toEqual([evidenceFileName(1)]);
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

  it('a torn end longer than a window is cut off after the last whole line, or the file emptied: lost blocks read as zeros', async () => {
    // What was flushed before, and how many records the batch has whose blocks are lost.
    for (const [held, lost] of [[3, 400], [0, 400], [300, 3_000]] as const) {
      const { dir, disk, view, sink } = await sinkAlone();
      if (held > 0) await sink.write(span(1, held), signal());
      view.failSync('.jsonl', true);
      await expect(sink.write(span(held + 1, held + lost), signal())).rejects.toThrow();
      // Another process dies in its first line; its flush, and the directory's, take the file's size to the disk.
      const { io } = disk.view();
      const torn = await io.open(join(dir, evidenceFileName(1)), 'a');
      await torn.write('{"evidenceSeq":');
      await torn.sync();
      await (await io.open(dir, 'r')).sync();
      const to = PowerCut.restore(disk.cut(), dir, `${dir}-after`);
      const bytes = readFileSync(join(to, evidenceFileName(1)));
      expect(bytes.length - bytes.lastIndexOf(0x0a)).toBeGreaterThan(lost * 200);
      const next = createFileEvidenceSink({ dir: to }, new PowerCut([to]).view().io);
      expect(await next.write(span(held + 1, held + lost), signal())).toEqual({ ackedThroughSeq: held + lost });
      expect([readdirSync(to), inFiles(to)]).toEqual([[evidenceFileName(1)], numbers(1, held + lost)]);
      await next.close?.();
    }
  });

  it('a read that the disk cuts short is no line end that is missing: nothing is cut for it', async () => {
    // A bad sector: the kernel gives what is before it, then an error, or nothing more.
    for (const then of ['EIO', 'ended before its size'] as const) {
      const { dir, view, sink, again } = await sinkAlone();
      await sink.write(span(1, 600), signal());
      const before = contents(dir);
      let reads = 0;
      const cutShort = (handle: FileHandle) => (window: Buffer, offset: number, length: number, at: number) => {
        if ((reads += 1) === 1) return handle.read(window, offset, Math.min(length, 1_000), at);
        return then === 'EIO' ? Promise.reject(new Error('EIO')) : Promise.resolve({ bytesRead: 0, buffer: window });
      };
      const next = again(changing(view.io, (handle, _, flags) => (flags !== 'r+' ? undefined : { read: cutShort(handle) })));
      await expect(next.write(span(601, 602), signal())).rejects.toThrow(then);
      expect(contents(dir)).toEqual(before);
    }
  });

  it('a file replaced between the cut of its torn line and its opening for appends is not written to unread', async () => {
    const { dir, view, again } = await sinkAlone();
    const file = join(dir, evidenceFileName(1));
    const torn = `${span(1, 3).map((r) => `${JSON.stringify(r)}\n`).join('')}{"evidenceSeq":4,"ha`;
    writeFileSync(file, torn, { mode: 0o600 });
    let armed = true;
    const sink = again(
      changing(view.io, (handle) => ({
        truncate: async (length: number) => {
          if (armed) {
            writeFileSync(`${dir}.hand`, torn, { mode: 0o600 });
            renameSync(`${dir}.hand`, file);
          }
          armed = false;
          return handle.truncate(length);
        },
      })),
    );
    await expect(sink.write(span(4, 6), signal())).rejects.toThrow('was moved or replaced');
    expect(readFileSync(file, 'utf8')).toBe(torn);
    expect(await sink.write(span(4, 6), signal())).toEqual({ ackedThroughSeq: 6 });
    expect(inFiles(dir)).toEqual(numbers(1, 6));
  });

  it('a file replaced while a batch finishes it, or before the next one is there, is noticed', async () => {
    for (const when of ['fsync', 'open'] as const) {
      const { dir, disk, view, again } = await sinkAlone();
      const [third, fifth] = [evidenceFileName(3), evidenceFileName(5)];
      const replace = (): void => renameSync(`${dir}.old`, join(dir, third));
      let armed = false;
      const opened: string[] = [];
      const io: FileSinkIo = {
        ...view.io,
        open: (path, flags, mode) => {
          opened.push(path);
          if (armed && when === 'open' && path.endsWith(fifth)) {
            armed = false;
            replace();
          }
          return view.io.open(path, flags, mode);
        },
      };
      const sink = again(io, 700);
      await sink.write(span(1, 3), signal());
      copyFileSync(join(dir, third), `${dir}.old`);
      armed = true;
      const held = when === 'fsync' ? view.hold(third) : undefined;
      const writing = sink.write(span(4, 9), signal());
      if (held !== undefined) {
        await held.reached;
        replace();
        held.release();
      }
      await expect(writing).rejects.toThrow('was moved or replaced');
      expect(opened.includes(join(dir, fifth))).toBe(when === 'open');
      expect(inFiles(dir)).toEqual(numbers(1, 3));
      expect(await sink.write(span(4, 9), signal())).toEqual({ ackedThroughSeq: 9 });
      expect([onDisk(disk, dir), inFiles(dir)]).toEqual([numbers(1, 9), numbers(1, 9)]);
    }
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

describe('the checkpoint file answers only with what is on disk', () => {
  const setting = { alg: 'sha384', contentKeyId: 'k1', principalKeyId: 'p1' } as const;
  const cpAt = (seq: number, prev: Checkpoint | null): Checkpoint => ({
    v: 0, deployment: 'd', seq, head: POLICY, evidenceSeq: seq, evidenceHead: POLICY, policyHash: POLICY, setting, ts: T0, prev: prev === null ? null : checkpointDigest(prev),
  });
  const first = cpAt(1, null);
  /** The seqs of the file after a cut; the file reads the same now. */
  const held = (disk: PowerCut, dir: string): number[] => {
    const text = disk.cut().get(dir)!.get(CHECKPOINTS_FILE)?.toString('utf8') ?? '';
    expect(text).toBe(readFileSync(join(dir, CHECKPOINTS_FILE), 'utf8'));
    const parsed = parseCheckpointsFile(text);
    expect(parsed).not.toHaveProperty('problem', expect.any(String));
    return (parsed as { checkpoints: readonly Checkpoint[] }).checkpoints.map((cp) => cp.seq);
  };

  const lineOf = (cp: Checkpoint): string => `${canonicalise(cp, { undefinedMembers: 'omit' })}\n`;
  const seqsOf = (text: string): number[] => (parseCheckpointsFile(text) as { checkpoints: readonly Checkpoint[] }).checkpoints.map((cp) => cp.seq);

  it('after a flush that failed, the store answers only from the lines before, appends nothing and says so once; the line stays, and another copy goes on from it', async () => {
    const [second, third] = [cpAt(2, first), cpAt(3, cpAt(2, first))];
    for (const how of ['first', 'later', 'directory'] as const) {
      const { dir, view, sink, again } = await sinkAlone();
      const file = join(dir, CHECKPOINTS_FILE);
      const said: string[] = [];
      onCheckpointDoubt(sink, (line) => said.push(line));
      const store = sink.checkpoints!;
      if (how === 'later') await store.append(first, signal());
      const [failing, next] = how === 'later' ? [second, third] : [first, second];
      view.failSync(how === 'directory' ? dir : CHECKPOINTS_FILE);
      await expect(store.append(failing, signal())).rejects.toThrow('EIO');
      const left = `${how === 'later' ? lineOf(first) : ''}${lineOf(failing)}`;
      for (const then of ['at once', 'reopened', 'closed']) {
        if (then === 'reopened') await fileSinkReopen(sink)!();
        if (then === 'closed') await sink.close();
        await expect(store.latest(signal())).rejects.toThrow('may not be on disk');
        for (const cp of [failing, next]) await expect(store.append(cp, signal())).rejects.toThrow('adds none until it is restarted');
        expect(readFileSync(file, 'utf8')).toBe(left);
      }
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(`a flush of the checkpoint file ${file} failed (EIO`);
      const other = again().checkpoints!;
      expect(await other.latest(signal())).toEqual(failing);
      expect(await other.append(next, signal())).toEqual({ ok: true });
      expect(readFileSync(file, 'utf8')).toBe(left + lineOf(next));
      await expect(store.latest(signal())).rejects.toThrow('may not be on disk');
    }
  });

  it('a write that failed leaves no doubt: the next append cuts what has no line end, and a line that got there whole is flushed first', async () => {
    for (const wrote of [0, 40, Infinity]) {
      const { dir, disk, view, again } = await sinkAlone();
      let failing = false;
      const sink = again(
        changing(view.io, (handle) => ({
          write: async (data: string) => {
            if (!failing) return handle.write(data);
            failing = false;
            if (wrote > 0) await handle.write(Buffer.from(data).subarray(0, wrote));
            throw new Error('ENOSPC');
          },
        })),
      );
      const said: string[] = [];
      onCheckpointDoubt(sink, (line) => said.push(line));
      const store = sink.checkpoints!;
      await store.append(first, signal());
      failing = true;
      await expect(store.append(cpAt(2, first), signal())).rejects.toThrow('ENOSPC');
      expect((await store.latest(signal()))!.seq).toBe(wrote === Infinity ? 2 : 1);
      expect(await store.append(cpAt(2, first), signal())).toEqual({ ok: true });
      expect(held(disk, dir)).toEqual([1, 2]);
      expect(said).toEqual([]);
    }
  });

  it('no call that fails, before or after it did its work, takes a whole line off the file; a copy that reads at every step finds its line again', async () => {
    const chain = [first];
    for (let seq = 2; seq <= 5; seq += 1) chain.push(cpAt(seq, chain.at(-1)!));
    const torn = '{"v":0,"deployment":"d","se';
    const names = new Set<string>();
    for (const late of [false, true]) {
      for (let k = 0, came = true; came; k += 1) {
        const { dir, view, again } = await sinkAlone();
        const file = join(dir, CHECKPOINTS_FILE);
        const other = again(view.io).checkpoints!;
        writeFileSync(file, `${lineOf(first)}${torn}`, { mode: 0o600 });
        let wholes = lineOf(first);
        let made = 0;
        let watching = true;
        /** What the other copy reads now is the last whole line, and every whole line there was is still there. */
        const look = async (): Promise<void> => {
          if (!watching) return;
          const text = readFileSync(file, 'utf8');
          const now = text.slice(0, text.lastIndexOf('\n') + 1);
          expect(now.startsWith(wholes)).toBe(true);
          wholes = now;
          expect(lineOf((await other.latest(signal()))!)).toBe(now.slice(now.lastIndexOf('\n', now.length - 2) + 1));
        };
        const io = everyCall(view.io, async (name, run) => {
          const fails = made++ === k;
          names.add(name);
          // A close that fails has closed the file all the same.
          if (fails && !late && name !== 'close') throw new Error('EIO');
          const answer = await run();
          await look();
          if (fails && name.startsWith('open')) await (answer as FileHandle).close();
          if (fails) throw new Error('EIO');
          return answer;
        });
        const run = async (sink: EvidenceSink): Promise<void> => {
          const store = sink.checkpoints!;
          for (const cp of chain.slice(1, 4)) {
            await store.append(cp, signal()).catch(() => undefined);
            await store.latest(signal()).catch(() => undefined);
          }
          await fileSinkReopen(sink)!();
          await store.append(chain[4]!, signal()).catch(() => undefined);
          await sink.close();
        };
        await run(again(io));
        came = made > k;
        watching = false;
        // A new process goes on, whatever was left.
        const store = again(view.io).checkpoints!;
        const latest = (await store.latest(signal()))!;
        expect(await store.append(cpAt(9, latest), signal())).toEqual({ ok: true });
        const text = readFileSync(file, 'utf8');
        expect(text.startsWith(wholes)).toBe(true);
        expect(seqsOf(text)).toEqual([...chain.slice(0, latest.seq).map((cp) => cp.seq), 9]);
      }
    }
    // The calls that this went through: a later one that changes the file belongs here too.
    expect([...names].sort()).toEqual(['close', 'mkdir', 'open a', 'open r', 'read', 'stat', 'sync', 'truncate', 'write']);
  });

  it('what a process that died before its fsync left is flushed with its name before the first answer; when that fails, there is none', async () => {
    for (const ask of ['latest', 'append'] as const) {
      const { dir, disk, view, sink, again } = await sinkAlone();
      const gone = view.hold(CHECKPOINTS_FILE);
      sink.checkpoints!.append(first, signal()).catch(() => undefined);
      await gone.reached;
      await view.kill();
      expect(disk.cut().get(dir)!.size).toBe(0);
      const answer = (store: CheckpointStore): Promise<unknown> => (ask === 'latest' ? store.latest(signal()) : store.append(first, signal()));
      const next = disk.view();
      const store = again(next.io).checkpoints!;
      expect(await answer(store)).toEqual(ask === 'latest' ? first : { ok: true });
      expect(held(disk, dir)).toEqual([1]);
      const synced = next.synced.length;
      await answer(store);
      expect(next.synced.length).toBe(synced);
      const failing = disk.view();
      const other = again(failing.io).checkpoints!;
      failing.failSync(CHECKPOINTS_FILE);
      await expect(answer(other)).rejects.toThrow('EIO');
      await expect(answer(other)).rejects.toThrow('may not be on disk');
    }
  });

  it('an answer without a flush needs the file as it was flushed: not one that was edited, or that another process wrote to meanwhile', async () => {
    const { dir, disk, view, sink } = await sinkAlone();
    const store = sink.checkpoints!;
    const file = join(dir, CHECKPOINTS_FILE);
    const [second, third] = [cpAt(2, first), cpAt(3, cpAt(2, first))];
    await store.append(first, signal());
    const flush = view.hold(CHECKPOINTS_FILE);
    const appending = store.append(second, signal());
    await flush.reached;
    const other = await disk.view().io.open(file, 'a');
    await other.write(lineOf(third));
    flush.release();
    expect(await appending).toEqual({ ok: true });
    expect(await store.latest(signal())).toEqual(third);
    expect(held(disk, dir)).toEqual([1, 2, 3]);
    let synced = view.synced.length;
    await store.latest(signal());
    expect(view.synced.length).toBe(synced);
    // As many bytes, in the same file.
    await tick();
    writeFileSync(file, readFileSync(file));
    synced = view.synced.length;
    await store.latest(signal());
    expect(view.synced.slice(synced)).toEqual([file, dir]);
  });

  it('the cut of a torn line that could not be flushed is such a failure too; said once, however many calls fail; an append given up before its write leaves no doubt', async () => {
    const start = async (io: (view: DiskView) => FileSinkIo) => {
      const { dir, view, again } = await sinkAlone();
      const file = join(dir, CHECKPOINTS_FILE);
      writeFileSync(file, `${lineOf(first)}{"v":0,`, { mode: 0o600 });
      const sink = again(io(view));
      const said: string[] = [];
      onCheckpointDoubt(sink, (line) => said.push(line));
      return { file, view, store: sink.checkpoints!, said };
    };
    const cut = await start((view) => changing(view.io, (_handle, _path, flags) => (flags === 'a' ? { sync: () => Promise.reject(new Error('EIO')) } : undefined)));
    await expect(cut.store.append(cpAt(2, first), signal())).rejects.toThrow('EIO');
    await expect(cut.store.append(cpAt(2, first), signal())).rejects.toThrow('adds none until it is restarted');
    expect(await cut.store.latest(signal())).toEqual(first);
    appendFileSync(cut.file, 'x');
    cut.view.failSync(CHECKPOINTS_FILE);
    await expect(cut.store.latest(signal())).rejects.toThrow('EIO');
    await expect(cut.store.latest(signal())).rejects.toThrow('may not be on disk');
    expect(cut.said).toHaveLength(1);

    const drain = new AbortController();
    const given = await start((view) =>
      changing(view.io, (handle) => ({
        truncate: async (length: number) => {
          await handle.truncate(length);
          drain.abort(new Error('gave up'));
        },
      })),
    );
    await expect(given.store.append(cpAt(2, first), drain.signal)).rejects.toThrow('gave up');
    expect(readFileSync(given.file, 'utf8')).toBe(lineOf(first));
    expect(await given.store.append(cpAt(2, first), signal())).toEqual({ ok: true });
    expect(given.said).toEqual([]);
  });

  it('a file whose flush failed stays refused, whatever is appended to it', async () => {
    const { dir, view, sink, again } = await sinkAlone();
    await sink.checkpoints!.append(first, signal());
    const store = again().checkpoints!;
    view.failSync(CHECKPOINTS_FILE);
    await expect(store.latest(signal())).rejects.toThrow('EIO');
    appendFileSync(join(dir, CHECKPOINTS_FILE), lineOf(cpAt(2, first)));
    await expect(store.latest(signal())).rejects.toThrow('may not be on disk');
  });

  it('a line is appended only to the file that was read, as it was read', async () => {
    for (const read of [undefined, `${lineOf(first)}{"v":0,"dep`]) {
      const { dir, view, again } = await sinkAlone();
      const file = join(dir, CHECKPOINTS_FILE);
      const theirs = `${lineOf(first)}{"v":0,"deployment":"d","se`;
      let put = true;
      const store = again({
        ...view.io,
        open: (path, flags, mode) => {
          if (put && flags === 'a') {
            put = false;
            writeFileSync(`${dir}.theirs`, theirs, { mode: 0o600 });
            renameSync(`${dir}.theirs`, file);
          }
          return view.io.open(path, flags, mode);
        },
      }).checkpoints!;
      if (read !== undefined) writeFileSync(file, read, { mode: 0o600 });
      const next = read === undefined ? first : cpAt(2, first);
      await expect(store.append(next, signal())).rejects.toThrow('was changed or replaced while the sink read it');
      expect(readFileSync(file, 'utf8')).toBe(theirs);
      expect(await store.append(cpAt(2, first), signal())).toEqual({ ok: true });
      expect((parseCheckpointsFile(readFileSync(file, 'utf8')) as { checkpoints: readonly Checkpoint[] }).checkpoints.map((cp) => cp.seq)).toEqual([1, 2]);
    }
  });
});

describe('once the drain gave a call up, the sink changes nothing', () => {
  const setting = { alg: 'sha384', contentKeyId: 'k1', principalKeyId: 'p1' } as const;
  const cp: Checkpoint = { v: 0, deployment: 'd', seq: 1, head: POLICY, evidenceSeq: 1, evidenceHead: POLICY, policyHash: POLICY, setting, ts: T0, prev: null };

  it('no write, creation, cut, removal or rename is asked for after the abort, at whatever call it comes', async () => {
    const newest = evidenceFileName(1);
    const scenarios: Readonly<Record<string, { readonly maxFileBytes?: number; run(dir: string, view: DiskView, again: (io: FileSinkIo) => EvidenceSink, io: FileSinkIo, abort: AbortSignal): Promise<unknown>; readonly changes: readonly string[] }>> = {
      'a batch over three files that fails and is taken back': {
        maxFileBytes: 700,
        run: async (_, view, again, io, abort) => {
          const sink = again(io);
          await again(view.io).write(span(1, 1), signal());
          view.failSync(evidenceFileName(5));
          await sink.write(span(2, 6), abort).catch(() => undefined);
          await sink.write(span(2, 6), abort);
        },
        changes: ['open ax', 'truncate', 'unlink', 'write'],
      },
      'a replay in a file of another process, with a torn end and a copy left there': {
        run: async (dir, view, again, io, abort) => {
          await again(view.io).write(span(1, 3), signal());
          appendFileSync(join(dir, newest), '{"torn');
          writeFileSync(join(dir, 'copy-0123456789ab.tmp'), 'x', { mode: 0o600 });
          await again(io).write(span(2, 4), abort);
        },
        changes: ['open ax', 'rename', 'truncate', 'unlink', 'write'],
      },
      'a checkpoint after a torn one': {
        run: async (dir, _, again, io, abort) => {
          writeFileSync(join(dir, CHECKPOINTS_FILE), '{"v":0,', { mode: 0o600 });
          await again(io).checkpoints!.append(cp, abort);
        },
        changes: ['truncate', 'write'],
      },
      'the first checkpoint': { run: (_dir, _view, again, io, abort) => again(io).checkpoints!.append(cp, abort), changes: ['open a', 'write'] },
    };
    for (const [name, { maxFileBytes, run, changes }] of Object.entries(scenarios)) {
      const seen = new Set<string>();
      for (let k = 0, came = true; came; k += 1) {
        const { dir, view, again } = await sinkAlone();
        const drain = new AbortController();
        const late: string[] = [];
        let made = 0;
        const own = new Set<string>();
        const io = everyCall(view.io, async (call, go, path) => {
          const creates = call === 'open ax' || (call === 'open a' && !existsSync(path));
          if (call === 'open ax' && path.includes('copy-')) own.add(path);
          // The sink's own copy is nobody else's, whenever it goes.
          if ((creates || ['write', 'truncate', 'unlink', 'rename'].includes(call)) && !(call === 'unlink' && own.has(path))) {
            seen.add(call);
            if (drain.signal.aborted) late.push(`${call} ${path.slice(dir.length + 1)}`);
          }
          const answer = await go();
          if (made++ === k) drain.abort(new Error('gave up'));
          return answer;
        });
        await run(dir, view, (over) => again(over, maxFileBytes), io, drain.signal).catch(() => undefined);
        came = drain.signal.aborted;
        expect([name, k, late]).toEqual([name, k, []]);
      }
      expect([name, [...seen].sort()]).toEqual([name, changes]);
    }
  });

  it('a removal, a cut and a rename are done when the call returns, with every thread of the pool taken', async () => {
    const { dir } = await sinkAlone();
    const [a, b, pipe] = [join(dir, 'a'), join(dir, 'b'), join(dir, 'pipe')];
    writeFileSync(a, 'abc');
    const handle = await NODE_IO.open(a, 'r+', undefined, false);
    execFileSync('mkfifo', [pipe]);
    // Each of these opens takes a thread until somebody writes.
    const taken = Array.from({ length: Number(process.env['UV_THREADPOOL_SIZE'] ?? 4) }, () => fsp.open(pipe, 'r'));
    const done = [NODE_IO.truncate(handle, 1)];
    const seen: unknown[] = [readFileSync(a, 'utf8')];
    done.push(NODE_IO.rename(a, b));
    seen.push(existsSync(a), existsSync(b));
    done.push(NODE_IO.unlink(b));
    seen.push(existsSync(b));
    const writer = openSync(pipe, 'r+');
    for (const reader of taken) await (await reader).close();
    closeSync(writer);
    await Promise.all(done);
    await handle.close();
    expect(seen).toEqual(['a', false, true, false]);
  });
});
