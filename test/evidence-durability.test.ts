/**
 * Evidence is acknowledged only when it is on disk on both sides (Phase 22): the drain sends no record the journal may
 * still lose, and the file sink acknowledges none its own files may still lose. The disk is the model of
 * `support/power-cut.ts`, which drops what wasn't fsynced; every copy here is one view of it.
 */
import { copyFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EvidenceBuffer } from '../src/evidence/buffer.js';
import { createEvidenceDrain, readPosition, SINK_POSITION_KEY } from '../src/evidence/drain.js';
import type { DrainOptions, EvidenceDrain } from '../src/evidence/drain.js';
import { createFileEvidenceSink } from '../src/evidence/file-sink.js';
import type { FileSinkIo } from '../src/evidence/file-sink.js';
import type { EvidenceSink } from '../src/evidence/sink.js';
import { KEPT_FILE } from '../src/journal/compaction.js';
import { prepareJournalDir } from '../src/journal/dir.js';
import { createFileStateStore, JOURNAL_FILE } from '../src/journal/file-store.js';
import type { FileStateStore } from '../src/journal/file-store.js';
import { createFileOps } from '../src/journal/fileops.js';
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

/** One lock table for the copies of a deployment; a copy that dies gives its locks back. */
function lockTable(): (owner: object) => LockProvider {
  const held = new Map<LockName, object>();
  return (owner) =>
    ({
      tryExclusive: (name: LockName) => !held.has(name) && held.set(name, owner) !== undefined,
      tryShared: () => true,
      release: (name: LockName) => void (held.get(name) === owner && held.delete(name)),
      held: (name: LockName) => (held.get(name) === owner ? 'exclusive' : null),
      close: () => [...held].forEach(([name, by]) => by === owner && held.delete(name)),
    }) as unknown as LockProvider;
}

interface Copy {
  readonly disk: DiskView;
  readonly store: FileStateStore;
  readonly logs: string[];
  /** Commits one evidence record; resolves once the commit does. */
  write(): Promise<boolean>;
  /** Starts this copy's drain to the deployment's sink. */
  drain(over?: Partial<DrainOptions>): Promise<EvidenceDrain>;
  kill(): void;
}

interface Deployment {
  readonly dir: string;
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
  const dir = await prepareJournalDir(join(root, 'journal'), { fileOps: createFileOps() });
  const sinkDir = join(root, 'sink');
  mkdirSync(sinkDir, { mode: 0o700 });
  const disk = new PowerCut([dir, sinkDir]);
  const locksOf = lockTable();
  let n = 0;
  const d: Deployment = {
    dir,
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
        kill() {
          dead = true;
          view.kill();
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
      const found = await recover(join(to, name), createFileOps(), {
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

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('the drain sends only what is on disk in the journal', () => {
  it("another copy's batch is sent only after this copy flushed the journal: that copy may die before its fsync", async () => {
    const d = await deployment();
    const [a, b] = [await d.start(), await d.start()];
    const held = a.disk.hold(JOURNAL_FILE);
    cleanups.push(() => a.kill());
    void a.write();
    await held.reached;
    await b.drain();
    await b.store.catchUp();
    await vi.waitFor(() => expect(d.acked).toBe(2), { timeout: 30_000 });
    await expectDurable(d);
    a.kill();
    await expectDurable(d);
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

  it('new records go to the file the directory has, when the newest file is replaced while a replay is read', async () => {
    const { dir, view, sink, again } = await sinkAlone();
    await sink.write(span(1, 10), signal());
    const name = readdirSync(dir)[0]!;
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
  });
});
