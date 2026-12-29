/**
 * I-1 (the duty review, 2026-12-10; its T3b), as real processes over one
 * journal: the kept file is deleted only by the compaction it belongs to.
 *
 * Copy A compacts while evidence is unsent (a kept file), the sink catches
 * up, and A's settle commits `kept: null`; A then stalls right before the
 * deletion (its compaction store waits there for the test, which stops the
 * process with `SIGSTOP`: its heartbeats stop as a paused copy's do). The
 * stop waits until A's lock worker has really released the journal's write
 * lock after the settle's flush (`stopOutsideWriteLock`, 21A-fix10): stopped
 * before that, A would keep the lock, and B's writes would wait out their 2 s
 * durable wait and be refused (`durable_timeout`). Copy B
 * takes the compaction duty over, writes evidence no sink has, and compacts:
 * a new kept file holds that evidence. A continues (`SIGCONT`) and runs its
 * deletion. The new kept file must survive, B's drain must send its evidence
 * (the sink's chain verifies, with nothing missing), and B's own settle must
 * then delete it.
 *
 * The children are bare copies (`dist/`: build first): a file store, the
 * duties at shortened timings (100 ms heartbeat, 5 s liveness, 200 ms retry; a
 * shorter liveness lets a busy machine stall a live holder past it, and the
 * duty changes hands before the test stops A),
 * the compaction duty with a size trigger the test arms and disarms, and a
 * one-shot drain to a reference file sink on request. Runs through
 * `npm run test:multi` (60 s per test; this one takes about 7 s). Waits are
 * on outcomes (an event, a status), never on a time.
 */
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyEvidenceChain } from '../../src/evidence/verify.js';
import { KEPT_FILE } from '../../src/journal/compaction.js';
import { prepareJournalDir } from '../../src/journal/dir.js';
import { createFileOps } from '../../src/journal/fileops.js';
import { completeLines } from '../support/complete-lines.js';
import { stopOutsideWriteLock } from '../support/copy-runner.js';

/** The repository's built package. */
const DIST = fileURLToPath(new URL('../../dist/', import.meta.url));

const CHILD = String.raw`
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const load = (path) => import(new URL(path, cfg.dist).href);
const { openJournalLocks } = await load('journal/locks.js');
const { createFileOps } = await load('journal/fileops.js');
const { createFileStateStore } = await load('journal/file-store.js');
const { createDuties } = await load('journal/duties.js');
const { COMPACTION_KEY, KEPT_FILE, createCompactionDuty, readCompactionRecord } = await load('journal/compaction.js');
const { buildClockEvidence, evidenceKey } = await load('state/records.js');
const { EvidenceBuffer } = await load('evidence/buffer.js');
const { createEvidenceDrain, readPosition, SINK_POSITION_KEY } = await load('evidence/drain.js');
const { fileEvidenceSink } = await load('evidence/file-sink.js');

const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const log = (line) => process.stderr.write(line + '\n');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const locks = await openJournalLocks(cfg.dir);
if (!locks.tryShared('presence')) throw new Error('the presence lock is taken');
const store = createFileStateStore({ durableWaitTimeoutMs: 30_000, dir: cfg.dir, fileOps: createFileOps(), locks, setting: cfg.setting, identity: cfg.identity, policyHash: cfg.policyHash, log });
await store.open();
const now = () => store.clock.now();

// The size trigger, armed by the test: until then nothing is due (the daily trigger is a day away).
const trigger = { atBytes: Number.MAX_SAFE_INTEGER, snapshotFactor: 1 };
// A settle's deletion reports itself; with stallSettle it first waits for the test's resume.
let resume = null;
const compacting = {
  get: (key, opts) => store.get(key, opts),
  commit: (batch) => store.commit(batch),
  catchUp: () => store.catchUp(),
  compactionStatus: () => store.compactionStatus(),
  compact: (opts) => store.compact(opts),
  freeBytes: () => store.freeBytes(),
  async deleteKeptFile(expected) {
    if (cfg.stallSettle) await new Promise((r) => { resume = r; send({ event: 'settled', expected }); });
    const deleted = await store.deleteKeptFile(expected);
    send({ event: 'deleted', expected, deleted });
    return deleted;
  },
};
const compaction = createCompactionDuty({ store: compacting, deployment: 'kept', subscribers: () => [], gateNow: now, policyHash: cfg.policyHash, tickMs: 50, sizeTrigger: trigger, log });
const duties = createDuties({ journalDir: cfg.dir, locks, store, writer: () => store.writerNumber, gateNow: now, log, ...cfg.duties });
duties.register('compaction', compaction);
await duties.start();

/** One drain from the stored position to the head, to the reference file sink, then stopped. */
async function drainOnce() {
  await store.catchUp();
  const sink = fileEvidenceSink({ dir: cfg.sinkDir });
  const buffer = new EvidenceBuffer({ limitBytes: 2 ** 30, log });
  const position = readPosition(await store.get(SINK_POSITION_KEY));
  await buffer.start({ store, freeBytes: () => store.freeBytes(), gateNow: now, policyHash: cfg.policyHash, ackedEvidenceSeq: position.evidenceSeq });
  const drain = createEvidenceDrain({ store, sink, buffer, sinkTimeoutMs: 5000, gateNow: now, delayMs: 1, pollMs: 20, sendIntervalMs: 0, backoffMs: { min: 10, max: 100 } });
  try {
    await drain.start(position);
    const head = buffer.headEvidenceSeq;
    const end = Date.now() + 15000;
    while (readPosition(await store.get(SINK_POSITION_KEY)).evidenceSeq < head) {
      if (Date.now() > end) throw new Error('the drain did not catch up');
      await sleep(20);
    }
    return { head, position: readPosition(await store.get(SINK_POSITION_KEY)) };
  } finally {
    await drain.stop();
    await sink.close();
  }
}

const ops = {
  async write({ n }) {
    const ids = [];
    for (let i = 0; i < n; i += 1) {
      const record = buildClockEvidence({ clock: { event: 'raised', wall: now(), highWater: now() + 1000 + i, stepMs: 1000 + i }, policyHash: cfg.policyHash });
      const written = await store.commit({ put: { [evidenceKey(record)]: record, ['state/' + record.decisionId]: { v: 0, pad: 'x'.repeat(2000) } } });
      if (!written.ok) throw new Error('commit refused: ' + written.conflict);
      ids.push(record.decisionId);
    }
    return ids;
  },
  arm() {
    trigger.atBytes = 1;
    return true;
  },
  disarm() {
    trigger.atBytes = Number.MAX_SAFE_INTEGER;
    return true;
  },
  async status() {
    await store.catchUp();
    const record = readCompactionRecord((await store.get(COMPACTION_KEY))?.value) ?? null;
    return { held: duties.held('compaction'), record, keptExists: existsSync(join(cfg.dir, KEPT_FILE)) };
  },
  async reads({ decisionId }) {
    await store.catchUp();
    const position = readPosition(await store.get(SINK_POSITION_KEY));
    const records = await store.readAfter(position.seq, { limit: 1000000 });
    return records.some((r) => r.kind === 'evidence' && r.record.decisionId === decisionId);
  },
  drain: drainOnce,
  resume() {
    if (resume === null) throw new Error('no settle is waiting');
    resume();
    return true;
  },
  async close() {
    await duties.stop();
    await store.close();
    locks.close();
    return true;
  },
};

for await (const line of createInterface({ input: process.stdin })) {
  const { id, op, args } = JSON.parse(line);
  try {
    send({ id, ok: true, result: await ops[op](args ?? {}) });
  } catch (error) {
    send({ id, ok: false, error: String(error && error.stack || error) });
  }
  if (op === 'close') process.exit(0);
}
`;

interface CompactionRecordSeen {
  readonly restatementSeq: number;
  readonly kept: { readonly evidenceSeq: number } | null;
}

interface Status {
  readonly held: boolean;
  readonly record: CompactionRecordSeen | null;
  readonly keptExists: boolean;
}

type Event = { readonly event: 'settled'; readonly expected: number } | { readonly event: 'deleted'; readonly expected: number; readonly deleted: boolean };

/** A bare copy in a child process, driven by JSON lines. */
class Copy {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  readonly #events: Event[] = [];
  #wake: (() => void) | null = null;
  #nextId = 1;
  #stderr = '';
  readonly #exited: Promise<void>;

  constructor(cfgFile: string, childFile: string) {
    this.#child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', childFile, cfgFile], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.#child.stderr.on('data', (chunk: Buffer) => {
      this.#stderr = (this.#stderr + chunk.toString('utf8')).slice(-8_000);
    });
    createInterface({ input: this.#child.stdout }).on('line', (line) => {
      const message = JSON.parse(line) as { id?: number; ok?: boolean; result?: unknown; error?: string } & Partial<Event>;
      if (message.id === undefined) {
        this.#events.push(message as Event);
        this.#wake?.();
        return;
      }
      const waiter = this.#pending.get(message.id);
      this.#pending.delete(message.id);
      if (message.ok === true) waiter?.resolve(message.result);
      else waiter?.reject(new Error(`${message.error}\n--- stderr ---\n${this.#stderr}`));
    });
    this.#exited = new Promise((resolve) => {
      this.#child.on('exit', () => {
        for (const waiter of this.#pending.values()) waiter.reject(new Error(`the copy exited\n--- stderr ---\n${this.#stderr}`));
        this.#pending.clear();
        resolve();
      });
    });
  }

  request<T>(op: string, args?: Record<string, unknown>): Promise<T> {
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.#child.stdin.write(`${JSON.stringify({ id, op, args })}\n`);
    });
  }

  /** The first event (reported so far or later) that `match` accepts. */
  async event(match: (event: Event) => boolean, ms = 30_000): Promise<Event> {
    const end = Date.now() + ms;
    for (;;) {
      const found = this.#events.find(match);
      if (found !== undefined) return found;
      if (Date.now() > end) throw new Error(`no such event in time\n--- stderr ---\n${this.#stderr}`);
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
        setTimeout(resolve, 100);
      });
    }
  }

  get pid(): number {
    return this.#child.pid ?? 0;
  }

  signal(signal: 'SIGSTOP' | 'SIGCONT' | 'SIGKILL'): void {
    if (this.#child.exitCode === null && this.#child.signalCode === null) this.#child.kill(signal);
  }

  async close(): Promise<void> {
    await this.request('close');
    await this.#exited;
  }

  async kill(): Promise<void> {
    this.signal('SIGCONT');
    this.signal('SIGKILL');
    await this.#exited;
  }
}

const roots: string[] = [];
const copies: Copy[] = [];

afterEach(async () => {
  for (const copy of copies.splice(0)) await copy.kill();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Polls `check` until it holds (an outcome, not a time), within `ms`. */
async function until<T>(read: () => Promise<T>, check: (value: T) => boolean, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (check(value)) return value;
    if (Date.now() > end) throw new Error(`condition not met in time: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Every evidence record the reference file sink received, in file order. */
function sinkRecords(dir: string): Record<string, unknown>[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.startsWith('evidence-') && name.endsWith('.jsonl'))
    .sort()
    .flatMap((name) =>
      completeLines(readFileSync(join(dir, name), 'utf8'))
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    );
}

describe('the kept file across copies (I-1)', () => {
  it(
    'T3b: copy A stalls between its settle commit and the deletion, copy B takes the duty over and compacts, A continues: B\'s kept file survives, its evidence reaches the sink, and B\'s settle deletes it',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'mcpack-mc-kept-'));
      roots.push(root);
      const dir = await prepareJournalDir(join(root, 'journal'), { fileOps: createFileOps() });
      const sinkDir = join(root, 'sink');
      const childFile = join(root, 'copy.mjs');
      writeFileSync(childFile, CHILD);
      const base = {
        dist: pathToFileURL(DIST).href,
        dir,
        sinkDir,
        setting: { alg: 'sha384', contentKeyId: 'k1', principalKeyId: 'p1' },
        identity: { generation: 1, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode: 'enforce' },
        policyHash: `sha384:${'4b'.repeat(48)}`,
        duties: { heartbeatMs: 100, livenessMs: 5_000, retryMs: 200 },
      };
      const start = async (name: string, stallSettle: boolean): Promise<Copy> => {
        const cfgFile = join(root, `${name}.json`);
        writeFileSync(cfgFile, JSON.stringify({ ...base, stallSettle }));
        const copy = new Copy(cfgFile, childFile);
        copies.push(copy);
        await until(() => copy.request<Status>('status'), () => true);
        return copy;
      };
      const keptPath = join(dir, KEPT_FILE);

      // A starts first and holds the compaction duty; B stands by.
      const a = await start('a', true);
      expect((await a.request<Status>('status')).held).toBe(true);
      const b = await start('b', false);
      expect((await b.request<Status>('status')).held).toBe(false);

      // A compacts while its evidence is unsent: a kept file. A's drain sends it; A settles and stalls before deleting.
      await a.request('write', { n: 3 });
      await a.request('arm');
      const first = (await until(() => a.request<Status>('status'), (s) => s.record?.kept != null)).record!;
      expect(existsSync(keptPath)).toBe(true);
      await a.request('drain');
      await a.event((e) => e.event === 'settled');
      // Not while A's lock worker still holds the write lock its settle's flush asked it to release (21A-fix10).
      await stopOutsideWriteLock(a, { root, journalDir: dir });

      // B writes evidence no sink has; it takes the duty over once A's heartbeat is stale, and compacts.
      const [unsent] = await b.request<string[]>('write', { n: 2 });
      await b.request('arm');
      const second = (
        await until(
          () => b.request<Status>('status'),
          (s) => s.held && s.record !== null && s.record.restatementSeq > first.restatementSeq && s.record.kept !== null,
        )
      ).record!;
      expect(existsSync(keptPath)).toBe(true);
      // No further compaction in B: the test watches this one's kept file.
      await b.request('disarm');

      // A continues and runs its deletion: the file is B's compaction's, so it stays.
      a.signal('SIGCONT');
      await a.request('disarm');
      await a.request('resume');
      const deletion = await a.event((e) => e.event === 'deleted');
      expect({ deletion, keptExists: existsSync(keptPath) }).toEqual({
        deletion: { event: 'deleted', expected: first.restatementSeq, deleted: false },
        keptExists: true,
      });

      // B's drain reads the evidence from the kept file and sends it; then B's own settle deletes the file.
      expect(await b.request<boolean>('reads', { decisionId: unsent })).toBe(true);
      await b.request('drain');
      expect(await b.event((e) => e.event === 'deleted')).toEqual({ event: 'deleted', expected: second.restatementSeq, deleted: true });
      expect(existsSync(keptPath)).toBe(false);

      // The sink: every evidence record once, in order, the chain verifying across both snapshots, B's unsent one in it.
      const sink = sinkRecords(sinkDir);
      const setting = (sink[0] as { nextHash: { alg: 'sha384'; contentKeyId: string; principalKeyId: string } }).nextHash;
      expect(verifyEvidenceChain(sink, { setting })).toMatchObject({ ok: true, records: sink.length });
      expect(sink.map((r) => r['evidenceSeq'])).toEqual(sink.map((_, i) => i + 1));
      expect(sink.filter((r) => r['decisionId'] === unsent)).toHaveLength(1);
      expect(sink.filter((r) => r['reason'] === 'restatement')).toHaveLength(2);

      await a.close();
      await b.close();
    },
    60_000,
  );
});
