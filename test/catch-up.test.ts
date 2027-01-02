/**
 * Several copies of one deployment in one process (plan 19-08 Task 1): two or
 * more file stores on one journal directory, with shared `FileOps` and an
 * in-process lock table standing in for the OS locks (D-19-35). MC-1 … MC-4,
 * the failed-state rules of catch-up (T-J1, T-J3 in process), generations,
 * fresh reads, the bounded close, the fairness yield, the Electron self-check
 * environment, the trusted read path, and two served copies (analytics across
 * copies, the generation drain).
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { nodeJournalStat } from '../src/journal/catch-up.js';
import { prepareRecord } from '../src/journal/chain.js';
import { WRITERS_KEY } from '../src/journal/compaction.js';
import { prepareJournalDir } from '../src/journal/dir.js';
import { probeFsync } from '../src/journal/fsync-probe.js';
import { catchUpFailedLine, createFileStateStore, JOURNAL_FILE, OTHERS_ACTIVE_MS } from '../src/journal/file-store.js';
import type { FileStateStore, FileStoreOptions, WriterIdentity } from '../src/journal/file-store.js';
import { createFileOps, JournalFailedError } from '../src/journal/fileops.js';
import type { FileOps } from '../src/journal/fileops.js';
import { decodeRecord, encodeBatch, encodeRecord, FORMAT_VERSION } from '../src/journal/format.js';
import type { JournalRecord } from '../src/journal/format.js';
import { endedHoldingLine, firstProcessWarning, openJournalLocks, probeChildEnv, probeExclusiveInChild } from '../src/journal/locks.js';
import type { LockMode, LockName, LockProvider } from '../src/journal/locks.js';
import { inspectJournal, recover } from '../src/journal/recover.js';
import { busyTriesForTests, createWriteLock, inProcessWriteLock, waitForLock, yieldHandoff } from '../src/journal/wait.js';
import type { WriteLock } from '../src/journal/wait.js';
import { JournalWriter } from '../src/journal/writer.js';
import type { WriterEntry } from '../src/journal/writer.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { drainingLine, journalSlotStore, startAssembled, SUPERSEDED_EXIT_CODE, SUPERSEDED_READ } from '../src/serve.js';
import { assembleEnforcing } from './support/enforce.js';
import type { Assembled, JournalIo, JournalSlot } from '../src/serve.js';
import { createGateClock } from '../src/state/memory-store.js';
import type { HashSetting, KeyRead } from '../src/state/store.js';
import type { DeploymentKeysConfig } from '../src/keys/provider.js';
import type { MCPackConfig } from '../src/types.js';
import { EvidenceBuffer } from '../src/evidence/buffer.js';
import { buildCallerEvidence, EVIDENCE_PREFIX, evidenceKey, outboxKey, withRecords } from '../src/state/records.js';
import { faultFs } from './support/fault-fs.js';
import { manualClock, sampleEvent, sampleEvidence } from './support/store-contract.js';
import { formatOf, switchCheckpoint, withHeader, writerRecord } from './support/journal-builder.js';

/** Whether the process is a single-file program (`node:sea`), for the tests that replace it. */
const sea = vi.hoisted(() => ({ is: false }));
vi.mock('node:sea', () => ({ isSea: () => sea.is }));

// ─── Fixtures ────────────────────────────────────────────────────────────────

const SETTING: HashSetting = Object.freeze({ alg: 'sha384', contentKeyId: 'k1', principalKeyId: 'k1' });
const POLICY = `sha384:${'b'.repeat(96)}` as const;
const OK = { ok: true };

/** One fingerprint per generation: copies of one generation share it. */
function identityOf(generation: number): WriterIdentity {
  return { generation, fingerprint: `sha384:${generation.toString(16).padStart(2, '0').repeat(48)}`, manifest: `sha384:${'e'.repeat(96)}`, mode: 'enforce' };
}

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function tempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(root);
  return root;
}

async function journalDir(): Promise<string> {
  return prepareJournalDir(join(await tempRoot('mcpack-cu-'), 'journal-dir'), { fileOps: createFileOps() });
}

/** Resolves once the I-worker's acquisition in progress met a busy lock: it tried while another process held it. */
async function triedWhileHeld(lock: WriteLock): Promise<void> {
  while ((busyTriesForTests(lock) ?? 0) < 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

const ticks = async (n = 5): Promise<void> => {
  for (let i = 0; i < n; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

/** A lock provider of the in-process lock table; `paused` makes its write lock look held by another process. */
interface TableLocks extends LockProvider {
  paused: boolean;
  /** Write-lock tries this provider made while paused: once above zero, its flush has passed the unlocked catch-up and waits. */
  pausedTries: number;
}

/** OS locks between in-process copies: an exclusive lock excludes every other holder, a shared one only an exclusive one. */
function lockTable(): { provider(): TableLocks } {
  const holders = new Map<LockName, Map<TableLocks, LockMode>>();
  const on = (name: LockName): Map<TableLocks, LockMode> => {
    let map = holders.get(name);
    if (map === undefined) holders.set(name, (map = new Map()));
    return map;
  };
  return {
    provider() {
      const p: TableLocks = {
        paused: false,
        pausedTries: 0,
        tryExclusive(name) {
          const map = on(name);
          if (map.has(p)) throw new Error(`already held: ${name}`);
          if (name === 'write' && p.paused) p.pausedTries += 1;
          if ((name === 'write' && p.paused) || map.size > 0) return false;
          map.set(p, 'exclusive');
          return true;
        },
        tryShared(name) {
          const map = on(name);
          if (map.has(p)) throw new Error(`already held: ${name}`);
          if ([...map.values()].includes('exclusive')) return false;
          map.set(p, 'shared');
          return true;
        },
        release(name) {
          on(name).delete(p);
        },
        held: (name) => on(name).get(p) ?? null,
        close() {
          for (const map of holders.values()) map.delete(p);
        },
      };
      return p;
    },
  };
}

interface Copy {
  readonly store: FileStateStore;
  readonly locks: TableLocks;
  /** Each batch catch-up handed to `onCaughtUp`. */
  readonly caught: JournalRecord[][];
  readonly superseded: number[];
  readonly logs: string[];
  gaps: number;
}

interface Copies {
  readonly dir: string;
  readonly path: string;
  readonly fileOps: FileOps;
  readonly table: ReturnType<typeof lockTable>;
  open(generation?: number, extra?: Partial<FileStoreOptions>): Promise<Copy>;
}

/** A journal directory shared by in-process copies (one `FileOps`, one lock table). */
async function shared(): Promise<Copies> {
  const dir = await journalDir();
  const fileOps = createFileOps();
  const table = lockTable();
  return {
    dir,
    path: join(dir, JOURNAL_FILE),
    fileOps,
    table,
    async open(generation = 1, extra = {}) {
      const locks = table.provider();
      const copy: Copy = { store: undefined as unknown as FileStateStore, locks, caught: [], superseded: [], logs: [], gaps: 0 };
      const store = createFileStateStore({
        durableWaitTimeoutMs: 30_000,
        dir,
        fileOps,
        locks,
        setting: SETTING,
        identity: identityOf(generation),
        policyHash: POLICY,
        onCaughtUp: (records) => void copy.caught.push([...records]),
        onSuperseded: (g) => void copy.superseded.push(g),
        onGap: () => void (copy.gaps += 1),
        log: (line) => void copy.logs.push(line),
        ...extra,
      });
      cleanups.push(() => store.close());
      await store.open();
      (copy as { store: FileStateStore }).store = store;
      return copy;
    },
  };
}

async function pair(): Promise<Copies & { a: Copy; b: Copy }> {
  const s = await shared();
  const a = await s.open();
  const b = await s.open();
  return { ...s, a, b };
}

/** Every record on disk, fully decoded and verified. */
async function recordsOn(path: string): Promise<JournalRecord[]> {
  const out: JournalRecord[] = [];
  const report = await inspectJournal(path, createFileOps(), { onBatch: (batch) => void out.push(...batch.records) });
  expect(report.damage).toBeNull();
  expect(report.tornTail).toBeNull();
  return out;
}

const stateKeys = (records: readonly JournalRecord[]): string[] => records.flatMap((r) => (r.kind === 'state' ? [r.key] : []));

/** A batch appended outside any store: `frames` under `writer`, at the journal's next seq. */
async function appendForged(path: string, writer: number, frames: (seq: number) => Uint8Array[]): Promise<void> {
  const report = await inspectJournal(path, createFileOps());
  const seq = report.headSeq + 1;
  appendFileSync(path, encodeBatch({ writer, firstSeq: seq, time: Date.now(), frames: frames(seq) }));
}

/** A correctly chained batch written by another process under `writer`'s number (T-J3's forger). */
async function writeChained(copies: Copies, writer: number, records: Parameters<typeof prepareRecord>[0][]): Promise<void> {
  const recovered = await recover(copies.path, createFileOps());
  const fileOps = createFileOps();
  const fd = await fileOps.open(copies.path, 'r+');
  const locks = copies.table.provider();
  expect(locks.tryExclusive('write')).toBe(true);
  // Like a copy at recovery, the forger's clock starts at the journal's highest batch time. On the wall clock
  // alone, a clock stepped back (WSL2 and VMs correct theirs) stamps the batch below the last one's, which the
  // chain refuses (record_invalid).
  const clock = createGateClock();
  if (recovered.maxTime !== null) clock.observe(recovered.maxTime);
  const forger = new JournalWriter({ fd, fileOps, locks, chain: recovered.chain, writer, offset: recovered.bytes, clock });
  let outcome = 'pending';
  const entry: WriterEntry = {
    records: records.map((r) => prepareRecord(r, 'sha384')),
    keys: new Set(),
    durable: true,
    decides: false,
    notAfter: undefined,
    bytes: 0,
    done: () => void (outcome = 'done'),
    fail: (failure) => void (outcome = failure.kind === 'conflict' ? failure.conflict : 'failed'),
  };
  await forger.writeLocked([entry]);
  locks.release('write');
  await fileOps.close(fd);
  expect(outcome).toBe('done');
}

/** A child process holding `file` exclusively until `release()`. */
async function holdInChild(file: string): Promise<{ release: () => Promise<void> }> {
  const source = `
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1]);
db.exec('PRAGMA busy_timeout = 0');
db.exec('BEGIN EXCLUSIVE');
process.stdout.write('held\\n');
process.stdin.resume();
process.stdin.on('end', () => { db.exec('ROLLBACK'); db.close(); process.exit(0); });
`;
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', source, file], { stdio: ['pipe', 'pipe', 'inherit'] });
  cleanups.push(() => void child.kill('SIGKILL'));
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    child.stdout.once('data', () => resolve());
    child.once('exit', () => reject(new Error('the holder exited')));
  });
  return {
    release: async () => {
      child.stdin.end();
      await exited;
    },
  };
}

// ─── MC-1 … MC-4 ──────────────────────────────────────────────────────────────

describe('catch-up between copies (MC-1 … MC-4)', () => {
  it("MC-1: catch-up applies another writer's batches before checking expect, and a stale read only conflicts", async () => {
    const { a, b, path } = await pair();
    expect(await a.store.commit({ put: { k: 1 } })).toEqual(OK);
    // A read that misses catches up first: a stale miss would refuse what another copy just made.
    const first = await b.store.get<number>('k');
    expect(first?.value).toBe(1);
    expect(await a.store.commit({ expect: { k: first!.version }, put: { k: 2 } })).toEqual(OK);
    // A read that finds the key may be one catch-up behind (ADR-001 §4.7 item 2).
    const old = await b.store.get<number>('k');
    expect(old).toEqual(first);
    // B's stale view passes at queue time; its flush catches up first, so the expect fails, and only that.
    const stale = b.store.commitQueued({ expect: { k: old!.version }, put: { k: 100 } });
    expect(await stale.queued).toEqual(OK);
    expect(await stale.durable).toEqual({ ok: false, conflict: 'version:k' });
    expect(b.store.journalMetrics().conflicts.crossCopy).toBe(1);
    expect(b.store.journalMetrics().conflicts.version).toBe(0);
    // That flush caught B up: a retry against what it now sees lands.
    const seen = await b.store.get<number>('k');
    expect(seen?.value).toBe(2);
    expect(await b.store.commit({ expect: { k: seen!.version }, put: { k: 3 } })).toEqual(OK);
    // A sees B's write once it catches up; no update was lost, and the journal verifies.
    expect((await a.store.get<number>('k', { fresh: true }))?.value).toBe(3);
    const records = await recordsOn(path);
    expect(stateKeys(records)).toEqual(['k', 'k', 'k']);
    expect(records.filter((r) => r.kind === 'state').map((r) => (r as { value: unknown }).value)).toEqual([1, 2, 3]);
    // Versions are seqs, so they agree across copies (D-19-17).
    expect((await a.store.get('k'))?.version).toBe((await b.store.get('k'))?.version);
  });

  it('MC-2: the cascade fails the stale batch and exactly the later queued batches that share its keys; they retry', async () => {
    const { a, b } = await pair();
    expect(await a.store.commit({ put: { k1: 'a0', k2: 'a0', k3: 'a0' } })).toEqual(OK);
    await b.store.catchUp();
    const v1 = (await b.store.get('k1'))!.version;
    const v3 = (await b.store.get('k3'))!.version;
    // B's flushes wait (another process holds the write lock) while B queues.
    b.locks.paused = true;
    const q0 = b.store.commitQueued({ put: { k2: 'b-early' } }); // before the stale batch: never failed
    const q1 = b.store.commitQueued({ expect: { k1: v1 }, put: { k1: 'b1' } }); // stale once A writes k1
    const q2 = b.store.commitQueued({ expect: { k1: (await b.store.get('k1'))!.version }, put: { k1: 'b2', k2: 'b2' } }); // read q1
    const q3 = b.store.commitQueued({ expect: { k3: v3 }, put: { k3: 'b3' } }); // independent
    const q4 = b.store.commitQueued({ expect: { k2: (await b.store.get('k2'))!.version }, put: { k2: 'b4' } }); // read q2
    // All five accepted at queue time before A writes: the conflicts come at B's flush, under the lock.
    expect(await Promise.all([q0, q1, q2, q3, q4].map((q) => q.queued))).toEqual(Array(5).fill(OK));
    expect(await a.store.commit({ expect: { k1: v1 }, put: { k1: 'a1' } })).toEqual(OK);
    b.locks.paused = false;
    expect(await Promise.all([q0.durable, q1.durable, q2.durable, q3.durable, q4.durable])).toEqual([
      expect.objectContaining({ ok: true }),
      { ok: false, conflict: 'version:k1' },
      { ok: false, conflict: 'version:k1' },
      expect.objectContaining({ ok: true }),
      { ok: false, conflict: 'version:k2' },
    ]);
    expect(b.store.journalMetrics().conflicts.crossCopy).toBe(3);
    // The callers read again (B caught up under the lock) and retry.
    const k1 = await b.store.get<string>('k1');
    expect(k1?.value).toBe('a1');
    expect(await b.store.commit({ expect: { k1: k1!.version }, put: { k1: 'b1' } })).toEqual(OK);
    const k2 = await b.store.get<string>('k2');
    expect(k2?.value).toBe('b-early');
    expect(await b.store.commit({ expect: { k2: k2!.version }, put: { k2: 'b4' } })).toEqual(OK);
    expect((await a.store.get<string>('k1', { fresh: true }))?.value).toBe('b1');
    expect((await a.store.get<string>('k3'))?.value).toBe('b3');
  });

  it('MC-3: a fresh read sees a batch another copy just wrote, and never repairs a torn tail', async () => {
    const { a, b, dir, path } = await pair();
    expect(await a.store.commit({ put: { x: 1 } })).toEqual(OK);
    expect((await b.store.get<number>('x'))?.value).toBe(1);
    expect(await a.store.commit({ put: { x: 2 } })).toEqual(OK);
    // A plain read that finds the key may be behind; a fresh one isn't.
    expect((await b.store.get<number>('x'))?.value).toBe(1);
    expect((await b.store.get<number>('x', { fresh: true }))?.value).toBe(2);
    expect(await a.store.commit({ put: { 'p/1': 'one', 'p/2': 'two' } })).toEqual(OK);
    const scanned: string[] = [];
    for await (const [key] of b.store.scan('p/', { fresh: true })) scanned.push(key);
    expect(scanned).toEqual(['p/1', 'p/2']);
    // Only A's batches reach B's onCaughtUp, never B's own.
    expect(b.caught.flat().every((r) => r.kind !== 'writer' || (r as { writer: number }).writer !== b.store.writerNumber)).toBe(true);

    // A writer killed mid-batch leaves part of a batch at the end.
    const head = (await inspectJournal(path, createFileOps())).headSeq;
    const whole = encodeBatch({ writer: 9, firstSeq: head + 1, time: Date.now(), frames: [Buffer.from('{"v":0}')] });
    const torn = whole.subarray(0, whole.length - 3);
    appendFileSync(path, torn);
    const size = statSync(path).size;
    expect((await b.store.get<number>('x', { fresh: true }))?.value).toBe(2);
    expect(statSync(path).size).toBe(size);
    const quarantine = (): string[] => (existsSync(join(dir, 'quarantine')) ? readdirSync(join(dir, 'quarantine')) : []);
    expect(quarantine()).toEqual([]);
    expect(b.store.journalMetrics().state).toBe('ok');

    // The next writer, under the lock, repairs it: quarantined, cut, and its gap written first.
    expect(await b.store.commit({ put: { y: 2 } })).toEqual(OK);
    expect(quarantine()).toEqual([expect.stringMatching(new RegExp(`^torn-${head + 1}-\\d+\\.bin$`))]);
    expect(b.gaps).toBe(1);
    const records = await recordsOn(path);
    const gapAt = records.findIndex((r) => r.kind === 'evidence' && r.record.phase === 'gap');
    expect(gapAt).toBeGreaterThan(0);
    expect(records[gapAt + 1]).toMatchObject({ kind: 'state', key: 'y' });
    expect((await a.store.get<number>('y', { fresh: true }))?.value).toBe(2);
  });

  it('MC-4: a replaced journal file (new inode) is detected and reloaded before the next write', async () => {
    const { a, b, path } = await pair();
    expect(await a.store.commit({ put: { k: 1 } })).toEqual(OK);
    const before = statSync(path).ino;
    // Compaction's rename in miniature (19-15 writes the real snapshot): the same bytes under a new inode.
    copyFileSync(path, `${path}.new`);
    renameSync(`${path}.new`, path);
    expect(statSync(path).ino).not.toBe(before);
    // B's next write reopens the new file and rebuilds its view from it, then appends there.
    expect(await b.store.commit({ put: { m: 2 } })).toEqual(OK);
    expect((await b.store.get<number>('k'))?.value).toBe(1);
    expect(stateKeys(await recordsOn(path))).toEqual(['k', 'm']);
    // A still holds the replaced file's descriptor; a fresh read notices and reloads too.
    expect((await a.store.get<number>('m', { fresh: true }))?.value).toBe(2);
    expect(await a.store.commit({ put: { n: 3 } })).toEqual(OK);
    expect(stateKeys(await recordsOn(path))).toEqual(['k', 'm', 'n']);
    expect(a.store.journalMetrics().state).toBe('ok');
    // A queued batch is checked again against the rebuilt view.
    a.locks.paused = true;
    const queued = a.store.commitQueued({ expect: { n: (await a.store.get('n'))!.version }, put: { n: 4 } });
    copyFileSync(path, `${path}.new`);
    renameSync(`${path}.new`, path);
    a.locks.paused = false;
    expect(await queued.durable).toEqual(expect.objectContaining({ ok: true }));
  });
});

describe('a replaced file never trips the failed state', () => {
  it("compaction's rename (a new inode holding this copy's own batches) is reloaded, under the lock and in a fresh read, without a failed state, a log line or a record counted twice", async () => {
    const { a, b, path } = await pair();
    // Both copies have batches of their own in the file.
    expect(await a.store.commit({ put: { a1: 1 } })).toEqual(OK);
    expect(await b.store.commit({ put: { b1: 1 } })).toEqual(OK);
    for (let round = 0; round < 3; round += 1) {
      copyFileSync(path, `${path}.new`);
      renameSync(`${path}.new`, path);
      // B, with a batch queued against its own earlier write, meets the new file under the lock; A in a fresh read.
      b.locks.paused = true;
      const queued = b.store.commitQueued({ expect: { b1: (await b.store.get('b1'))!.version }, put: { b1: round + 2 } });
      expect((await a.store.get<number>('b1', { fresh: true }))?.value).toBe(round + 1);
      b.locks.paused = false;
      expect(await queued.durable).toEqual(expect.objectContaining({ ok: true }));
      expect(await a.store.commit({ put: { [`a${round + 2}`]: 1 } })).toEqual(OK);
    }
    await b.store.catchUp();
    for (const copy of [a, b]) {
      expect(copy.store.journalMetrics().state).toBe('ok');
      expect(copy.store.journalMetrics().conflicts.crossCopy).toBe(0);
      expect(copy.logs).toEqual([]);
      expect(copy.store.supersededBy).toBeNull();
    }
    // Each of the other copy's records reached onCaughtUp once, rebuilds included.
    expect(stateKeys(a.caught.flat()).filter((k) => k === 'b1')).toHaveLength(4);
    expect(stateKeys(b.caught.flat()).filter((k) => k.startsWith('a'))).toEqual(['a1', 'a2', 'a3', 'a4']);
    expect(stateKeys(await recordsOn(path))).toHaveLength(8);
  });
});

// ─── The failed state from catch-up ─────────────────────────────────────────

describe('catch-up puts a copy in the failed state', () => {
  it('T-J1 in process: a forged line with a valid CRC and no valid chain link is refused by a fresh read and under the lock', async () => {
    const s = await shared();
    const a = await s.open();
    expect(await a.store.commit({ put: { 'plan/x': { used: 9 } } })).toEqual(OK);
    // A state record refilling the plan, with checksums but a wrong chain link.
    await appendForged(s.path, 99, (seq) => [
      encodeRecord({ v: 0, kind: 'state', seq, prev: `sha384:${'0'.repeat(96)}`, hash: `sha384:${'1'.repeat(96)}`, key: 'plan/x', value: { used: 0 } } as unknown as JournalRecord),
    ]);
    expect((await a.store.get('plan/x', { fresh: true }))?.value).toEqual({ used: 9 });
    expect(a.store.journalMetrics().state).toBe('failed');
    const error = await a.store.commit({ put: { z: 1 } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JournalFailedError);
    expect((error as JournalFailedError).failure.code).toBe('JOURNAL_DAMAGED');
    expect(a.logs).toEqual([catchUpFailedLine(a.store.writerNumber, (error as JournalFailedError).failure.message)]);
    expect(a.logs[0]).toContain(`writer ${a.store.writerNumber}, pid ${process.pid}`);
    expect(a.logs[0]).toContain('catch-up found the journal damaged');
    // The failed copy takes the write lock and keeps it, so no copy writes behind the forgery.
    await vi.waitFor(() => expect(a.locks.held('write')).toBe('exclusive'));
    // Under the lock, a copy that writes next refuses it as well (recovery's check).
    const t = await shared();
    const c = await t.open();
    await appendForged(t.path, 99, (seq) => [
      encodeRecord({ v: 0, kind: 'state', seq, prev: `sha384:${'0'.repeat(96)}`, hash: `sha384:${'1'.repeat(96)}`, key: 'plan/x', value: { used: 0 } } as unknown as JournalRecord),
    ]);
    const refused = await c.store.commit({ put: { z: 1 } }).catch((e: unknown) => e);
    expect((refused as JournalFailedError).failure.code).toBe('JOURNAL_DAMAGED');
    // Found by the catch-up before the lock: the copy takes the lock and keeps it (fail closed).
    await vi.waitFor(() => expect(c.locks.held('write')).toBe('exclusive'));
    // And at recovery, once the failed copy is gone, a new copy refuses to start.
    await c.store.close();
    await expect(t.open()).rejects.toThrow(/damaged/);
  });

  /** The next batch of `path`'s journal, correctly chained, its header naming `format`: a newer MCPack's when above 2. */
  const nextBatch = async (path: string, format: number, value: unknown = 2, writer = 99): Promise<Uint8Array> => {
    const report = await inspectJournal(path, createFileOps());
    const clock = createGateClock();
    if (report.maxTime !== null) clock.observe(report.maxTime);
    const chain = (await recover(path, createFileOps())).chain;
    const sealed = chain.seal([prepareRecord({ kind: 'state', key: 'k', value }, 'sha384')], { time: clock.now(), writer });
    const bytes = encodeBatch({ writer, firstSeq: report.headSeq + 1, time: clock.now(), frames: sealed.records.map((r) => encodeRecord(r)) });
    return withHeader(bytes, { format });
  };
  const newerText = (format: number): string =>
    `MCPack: the journal was written by a newer version of MCPack (format ${format}); this version reads formats 1, 2 and 3. Upgrade this copy or stop it.`;
  const codeOf = async (work: Promise<unknown>): Promise<string> => ((await work.catch((e: unknown) => e)) as JournalFailedError).failure.code;

  it('21A-02, 22-14: a batch of a newer format stops the copy where it is met, in an unlocked read or under the lock, with the startup text in one line; nothing is written after it', async () => {
    const s = await shared();
    const a = await s.open();
    const b = await s.open();
    b.locks.paused = true;
    expect(await a.store.commit({ put: { k: 1 } })).toEqual(OK);
    // Every batch the store wrote is format 3.
    const raw = readFileSync(s.path);
    let at = 0;
    const formats: number[] = [];
    while (at < raw.length) {
      formats.push(formatOf(raw.subarray(at)));
      at += 44 + raw.readUInt32LE(at + 24);
    }
    expect(formats.length).toBeGreaterThan(0);
    expect(new Set(formats)).toEqual(new Set([3]));
    // B queues a write, which waits for the lock; then a newer MCPack's batch is appended by another process.
    const queued = b.store.commitQueued({ put: { z: 1 } });
    expect(await queued.queued).toEqual(OK);
    await vi.waitFor(() => expect(b.locks.pausedTries).toBeGreaterThan(0));
    const newer = await nextBatch(s.path, 4);
    appendFileSync(s.path, newer);
    const before = { bytes: readFileSync(s.path), mtime: statSync(s.path).mtimeMs };

    // A meets it in an unlocked read: stopped there, not at its next write.
    expect((await a.store.get('k', { fresh: true }))?.value).toBe(1);
    expect(a.store.journalMetrics().state).toBe('failed');
    expect(a.logs).toEqual([catchUpFailedLine(a.store.writerNumber, newerText(4))]);
    await vi.waitFor(() => expect(a.locks.held('write')).toBe('exclusive'));
    // Every later write is refused with that reason, and nothing is said again.
    const error = await a.store.commit({ put: { z: 1 } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JournalFailedError);
    expect((error as JournalFailedError).failure).toMatchObject({ code: 'JOURNAL_NEWER_FORMAT', message: newerText(4) });
    await a.store.catchUp();
    expect(await a.store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).toEqual({ done: false, reason: 'unavailable' });
    expect(a.logs).toHaveLength(1);
    await a.store.close();

    // B meets it under the lock, at its queued write.
    b.locks.paused = false;
    expect(await codeOf(queued.durable)).toBe('JOURNAL_NEWER_FORMAT');
    expect(b.store.journalMetrics().state).toBe('failed');
    expect(b.logs).toEqual([catchUpFailedLine(b.store.writerNumber, newerText(4))]);
    await b.store.close();

    // The file is as the newer copy left it, and a copy that starts now refuses with the same text.
    await expect(s.open()).rejects.toThrow(newerText(4));
    expect(readFileSync(s.path)).toEqual(before.bytes);
    expect(statSync(s.path).mtimeMs).toBe(before.mtime);
    expect(existsSync(join(s.dir, 'quarantine')) ? readdirSync(join(s.dir, 'quarantine')) : []).toEqual([]);
  });

  it('22-14: a batch still being written never stops an unlocked read: a format-1, format-2 or format-3 batch cut anywhere in its header or its payload, or a newer header before its last byte; from that byte on the newer one stops it', async () => {
    const s = await shared();
    const a = await s.open();
    expect(await a.store.commit({ put: { k: 1 } })).toEqual(OK);
    const size = statSync(s.path).size;
    /** The file ends with the first `n` bytes of `batch`; past them, `nul` NUL bytes (a length the disk shows before the data). */
    const showing = async (batch: Uint8Array, n: number, nul = 0): Promise<unknown> => {
      truncateSync(s.path, size);
      appendFileSync(s.path, Buffer.concat([batch.subarray(0, n), Buffer.alloc(nul)]));
      return (await a.store.get('k', { fresh: true }))?.value;
    };
    for (const format of [1, 2, 3]) {
      const batch = await nextBatch(s.path, format);
      // The padding never completes the batch: its last byte is the end of a record's JSON.
      expect(batch.at(-1)).not.toBe(0);
      // Every length up to the whole header, then steps through the payload, and all but the last byte.
      for (let n = 0; n < batch.length; n = n < 48 ? n + 1 : n === batch.length - 1 ? batch.length : Math.min(n + 41, batch.length - 1)) {
        expect(await showing(batch, n)).toBe(1);
        expect(await showing(batch, n, batch.length - n)).toBe(1);
      }
      truncateSync(s.path, size);
    }
    const newer = await nextBatch(s.path, 4);
    // A header's last bytes are of its checksum, so they can be NUL (about 1 batch in 256): one batch here always ends so.
    let endsInNul = newer;
    for (let time = 1n; endsInNul[43] !== 0; time += 1n) endsInNul = withHeader(newer, { time });
    for (const batch of [newer, endsInNul]) {
      // With padding, the header is cut only up to its last byte that isn't NUL: past it, the NULs complete it.
      let last = 43;
      while (batch[last] === 0) last -= 1;
      for (let n = 0; n < 44; n += 1) {
        expect(await showing(batch, n)).toBe(1);
        if (n <= last) expect(await showing(batch, n, batch.length - n)).toBe(1);
      }
    }
    // A header whose checksum is valid but whose format is none this or a newer version writes is no newer MCPack's.
    expect(await showing(withHeader(newer, { format: 0 }), newer.length)).toBe(1);
    expect(a.store.journalMetrics().state).toBe('ok');
    expect(a.logs).toEqual([]);
    // The whole header is enough: its payload may still be on its way.
    await showing(newer, 44);
    expect(a.store.journalMetrics().state).toBe('failed');
    expect(a.logs).toEqual([catchUpFailedLine(a.store.writerNumber, newerText(4))]);
  }, 30_000);

  it('22-14: older formats stop nothing: a format-1 batch, and then a format-2 one, are read', async () => {
    const s = await shared();
    const a = await s.open();
    for (const [value, format] of [['one', 1], ['two', 2]] as const) {
      appendFileSync(s.path, await nextBatch(s.path, format, value));
      expect((await a.store.get('k', { fresh: true }))?.value).toBe(value);
    }
    expect(await a.store.commit({ put: { m: 1 } })).toEqual(OK);
    expect(a.logs).toEqual([]);
  });

  it("22-14: a newer copy's compaction (a new file that starts with a newer format) stops an unlocked read too, and the copy keeps the view it had", async () => {
    const s = await shared();
    const a = await s.open();
    expect(await a.store.commit({ put: { k: 1, m: 1 } })).toEqual(OK);
    const raw = readFileSync(s.path);
    const batches: Uint8Array[] = [];
    for (let at = 0; at < raw.length; ) {
      const end = at + 44 + raw.readUInt32LE(at + 24);
      batches.push(withHeader(raw.subarray(at, end), { format: FORMAT_VERSION + 1 }));
      at = end;
    }
    writeFileSync(`${s.path}.new`, Buffer.concat(batches));
    renameSync(`${s.path}.new`, s.path);
    const seen: string[] = [];
    for await (const [key] of a.store.scan('', { fresh: true })) seen.push(key);
    expect(a.store.journalMetrics().state).toBe('failed');
    expect(a.logs).toEqual([catchUpFailedLine(a.store.writerNumber, newerText(4))]);
    // Not an empty deployment: what it read before the new file is still there.
    expect(seen).toEqual(expect.arrayContaining(['k', 'm']));
    expect(await codeOf(a.store.commit({ put: { z: 1 } }))).toBe('JOURNAL_NEWER_FORMAT');
    expect(readFileSync(s.path)).toEqual(Buffer.concat(batches));
  });

  it('a copy stopped partway through a replaced file, in an unlocked read or under the lock, still reads the records it took from the new file', async () => {
    for (const locked of [false, true]) {
      const s = await shared();
      const a = await s.open();
      const b = await s.open();
      // The sink has everything, so B's compaction keeps no evidence and the new file is shorter than the old one.
      expect(await b.store.commit({ put: { 'mcpack/sink': { v: 0, evidenceSeq: 1e9 } } })).toEqual(OK);
      for (let i = 0; i < 6; i += 1) expect(await b.store.commit(withRecords({ put: { [`k${i}`]: i } }, { evidence: [sampleEvidence(`dec_${i}`)] }))).toEqual(OK);
      await a.store.catchUp();
      a.locks.paused = locked;
      const queued = locked ? a.store.commitQueued({ put: { z: 1 } }) : undefined;
      if (queued !== undefined) await vi.waitFor(() => expect(a.locks.pausedTries).toBeGreaterThan(0));
      expect(await b.store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true });
      const late = sampleEvidence('dec_late');
      expect(await b.store.commit(withRecords({ put: { after: 1 } }, { evidence: [late] }))).toEqual(OK);
      const size = statSync(s.path).size;
      appendFileSync(s.path, await nextBatch(s.path, 4));

      a.locks.paused = false;
      if (queued === undefined) await a.store.catchUp();
      else expect(await codeOf(queued.durable)).toBe('JOURNAL_NEWER_FORMAT');
      expect(a.store.journalMetrics()).toMatchObject({ state: 'failed', bytes: size });
      expect((await a.store.get('after'))?.value).toBe(1);
      expect((await a.store.get(evidenceKey(late)))?.value).toMatchObject({ decisionId: 'dec_late' });
      expect((await a.store.readAfter(0)).length).toBe((await b.store.readAfter(0)).length);
      await a.store.close();
    }
  });

  const stops = ['a damaged batch', 'a batch in its own name', 'a disk error', 'a newer first batch'] as const;
  for (const stop of stops) {
    it(`${stop} in a file that replaced the journal stops the copy, in an unlocked read or under the lock; it still reads the records of the file its view is of`, async () => {
      for (const locked of [false, true]) {
        const s = await shared();
        let failing: number | undefined;
        const fileOps: FileOps = {
          ...s.fileOps,
          readAt: async (fd, into, at) => {
            if (failing !== undefined && at >= failing) throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
            return s.fileOps.readAt(fd, into, at);
          },
        };
        const a = await s.open(1, { fileOps });
        const b = await s.open();
        expect(await a.store.commit({ put: { mine: 1 } })).toEqual(OK);
        expect(await b.store.commit({ put: { 'mcpack/sink': { v: 0, evidenceSeq: 1e9 } } })).toEqual(OK);
        for (let i = 0; i < 3; i += 1) expect(await b.store.commit(withRecords({ put: { [`k${i}`]: i } }, { evidence: [sampleEvidence(`dec_${i}`)] }))).toEqual(OK);
        await a.store.catchUp();
        const old = await a.store.readAfter(0);
        a.locks.paused = locked;
        const queued = locked ? a.store.commitQueued({ put: { z: 1 } }) : undefined;
        if (queued !== undefined) await vi.waitFor(() => expect(a.locks.pausedTries).toBeGreaterThan(0));
        expect(await b.store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true });
        const whole = await b.store.readAfter(0);
        const size = statSync(s.path).size;
        const next = await nextBatch(s.path, 2, 2, stop === 'a batch in its own name' ? a.store.writerNumber! : 99);
        if (stop === 'a damaged batch') appendFileSync(s.path, Buffer.concat([next, next]));
        else if (stop === 'a newer first batch') writeFileSync(s.path, withHeader(readFileSync(s.path), { format: FORMAT_VERSION + 1 }));
        else appendFileSync(s.path, next);
        if (stop === 'a disk error') failing = size;

        a.locks.paused = false;
        if (queued === undefined) await a.store.catchUp();
        else await expect(queued.durable).rejects.toThrow();
        failing = undefined;
        expect(a.store.journalMetrics().state).toBe('failed');
        const left = await a.store.readAfter(0);
        expect(left.slice(0, whole.length)).toEqual(stop === 'a newer first batch' ? old.slice(0, whole.length) : whole);
        expect((await a.store.get('mine'))?.value).toBe(1);
        await a.store.close();
      }
    });
  }

  it('a replaced file whose old descriptors can not be closed is followed all the same', async () => {
    const s = await shared();
    let failed = 0;
    let failing = false;
    const close = async (fd: number): Promise<void> => {
      await s.fileOps.close(fd);
      if (!failing) return;
      failed += 1;
      throw Object.assign(new Error('EIO: i/o error, close'), { code: 'EIO' });
    };
    const a = await s.open(1, { fileOps: { ...s.fileOps, close } });
    const b = await s.open();
    expect(await b.store.commit(withRecords({ put: { k: 1 } }, { evidence: [sampleEvidence('dec_k')] }))).toEqual(OK);
    await a.store.catchUp();
    expect(await b.store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true });
    failing = true;
    await a.store.catchUp();
    failing = false;
    expect(failed).toBe(2);
    expect(a.store.journalMetrics().state).toBe('ok');
    expect(await a.store.readAfter(0)).toEqual(await b.store.readAfter(0));
  });

  it('22-14: a new file whose first batch is not whole yet still drops the view: it is of the file that was replaced', async () => {
    const s = await shared();
    const a = await s.open();
    expect(await a.store.commit({ put: { k: 1 } })).toEqual(OK);
    writeFileSync(`${s.path}.new`, readFileSync(s.path).subarray(0, 60));
    renameSync(`${s.path}.new`, s.path);
    expect(await a.store.get('k', { fresh: true })).toBeUndefined();
    expect(a.store.journalMetrics().state).toBe('ok');
    expect(a.logs).toEqual([]);
  });

  it('22-14: a write that already has the lock when an unlocked read stops the copy writes nothing, whatever the file holds by then', async () => {
    const fault = faultFs();
    const s = await shared();
    const a = await s.open();
    // The stop line is the moment of the stop. The newer batch is cut there, as a newer copy cuts a torn one of its own.
    let size = 0;
    const lines: string[] = [];
    const b = await s.open(1, {
      fileOps: createFileOps(fault.raw),
      log: (line) => {
        lines.push(line);
        truncateSync(s.path, size);
      },
    });
    expect(await a.store.commit({ put: { k: 1 } })).toEqual(OK);
    await b.store.catchUp();
    // B's compaction waits for the write lock; its unlocked read, held in the file, meets the newer batch.
    b.locks.paused = true;
    const compaction = b.store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} });
    await vi.waitFor(() => expect(b.locks.pausedTries).toBeGreaterThan(0));
    size = statSync(s.path).size;
    appendFileSync(s.path, await nextBatch(s.path, 4));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let armed = true;
    fault.before('read', async () => {
      if (!armed) return;
      armed = false;
      await held;
    });
    const fresh = b.store.catchUp();
    await vi.waitFor(() => expect(armed).toBe(false));
    b.locks.paused = false;
    await vi.waitFor(() => expect(b.locks.held('write')).toBe('exclusive'));
    await ticks();
    const { ino } = statSync(s.path);
    release();
    await fresh;
    expect(await compaction).toEqual({ done: false, reason: 'unavailable' });
    expect(b.store.journalMetrics().state).toBe('failed');
    expect(lines).toEqual([catchUpFailedLine(b.store.writerNumber, newerText(4))]);
    expect(statSync(s.path)).toMatchObject({ ino, size });
    expect(b.locks.held('write')).toBe('exclusive');
  });

  it("T-J3 in process: a correctly chained batch under a copy's own writer number puts that copy in the failed state", async () => {
    const s = await shared();
    const a = await s.open();
    const b = await s.open();
    await writeChained(s, b.store.writerNumber!, [{ kind: 'state', key: 'hold/h1', value: { status: 'approved' } }]);
    // Another copy accepts it: correctly chained, under a writer that isn't its own.
    expect((await a.store.get('hold/h1', { fresh: true }))?.value).toEqual({ status: 'approved' });
    expect(a.store.journalMetrics().state).toBe('ok');
    // B knows it didn't write it.
    await b.store.catchUp();
    expect(b.store.journalMetrics().state).toBe('failed');
    expect((await b.store.commit({ put: { q: 1 } }).catch((e: unknown) => e)) as JournalFailedError).toMatchObject({ failure: { code: 'OWN_WRITER' } });
    expect(b.logs[0]).toContain(`writer number ${b.store.writerNumber}`);
  });

  it("a writer record claiming a copy's number, the file shrinking, a changed setting, and an unreadable journal fail it", async () => {
    // A writer record naming B's number, inside another writer's batch.
    const s = await shared();
    const a = await s.open();
    const b = await s.open();
    await writeChained(s, 77, [writerRecord(b.store.writerNumber!)]);
    await b.store.catchUp();
    expect(b.store.journalMetrics().state).toBe('failed');
    expect(b.logs[0]).toContain("this copy's number");
    await a.store.catchUp();
    expect(a.store.journalMetrics().state).toBe('ok');

    // The file lost bytes a copy had read.
    const t = await shared();
    const c = await t.open();
    expect(await c.store.commit({ put: { k: 1 } })).toEqual(OK);
    const d = await t.open();
    truncateSync(t.path, statSync(t.path).size - 10);
    await d.store.catchUp();
    // d's view ends where the file now ends minus its own writer batch: the fast path sees a shorter file.
    expect(d.store.journalMetrics().state).toBe('failed');
    expect(d.logs[0]).toContain('shorter than');

    // The hash setting changed under the copy (a switch another process wrote; 19-15's).
    const u = await shared();
    const e = await u.open();
    await writeChained(u, 50, [switchCheckpoint({ alg: 'sha384', contentKeyId: 'k2', principalKeyId: 'k1' })]);
    await e.store.catchUp();
    expect(e.store.journalMetrics().state).toBe('failed');
    expect((await e.store.commit({ put: { k: 1 } }).catch((x: unknown) => x)) as JournalFailedError).toMatchObject({ failure: { code: 'SETTING_CHANGED' } });

    // Reading the journal failed.
    const fault = faultFs();
    const v = await shared();
    const f = await v.open(1, { fileOps: createFileOps(fault.raw) });
    const g = await v.open();
    expect(await g.store.commit({ put: { k: 1 } })).toEqual(OK);
    fault.fail('read', 'EIO');
    await f.store.catchUp();
    expect((await f.store.commit({ put: { k: 2 } }).catch((x: unknown) => x)) as JournalFailedError).toMatchObject({ failure: { code: 'JOURNAL_UNREADABLE' } });
  });
});

// ─── Generations ─────────────────────────────────────────────────────────────

describe('generations seen while catching up', () => {
  it('a higher generation is reported once; the copy keeps writing until its assembly drains it', async () => {
    const s = await shared();
    const a = await s.open(1);
    await s.open(2);
    expect(a.store.supersededBy).toBeNull();
    await a.store.catchUp();
    expect(a.superseded).toEqual([2]);
    expect(a.store.supersededBy).toBe(2);
    // Another copy of generation 2 isn't reported again; generation 3 is.
    await s.open(2);
    await s.open(3);
    expect(await a.store.commit({ put: { k: 1 } })).toEqual(OK);
    expect(a.superseded).toEqual([2, 3]);
    // A copy without a generation is never superseded.
    const t = await shared();
    const none = await t.open(1, { identity: { ...identityOf(1), generation: null } });
    await t.open(5);
    await none.store.catchUp();
    expect(none.superseded).toEqual([]);
  });
});

// ─── The generation fence (21A-04; draft 1.7 parts 1 to 3) ──────────────────

/** How a newer generation becomes visible: its own `writer` record, or the `mcpack/writers` record a compaction writes in its place. */
type WriterForm = 'writer' | 'mcpack/writers';
const FORMS: readonly WriterForm[] = ['writer', 'mcpack/writers'];

/** A copy of generation 2 starts (a `writer` record), or a state record restates it as a compaction does. */
async function newerGeneration(s: Copies, form: WriterForm, generation = 2): Promise<void> {
  if (form === 'writer') {
    await s.open(generation);
    return;
  }
  const writer = await s.open(1, { identity: { ...identityOf(1), generation: null } });
  const restated = { v: 0, maxWriter: 40, generation, fingerprint: identityOf(generation).fingerprint };
  expect(await writer.store.commit({ put: { [WRITERS_KEY]: restated } })).toEqual(OK);
}

/** A caller evidence record for the batches below. */
function callerEvidence(decisionId: string, phase: 'authorized' | 'completed' | 'denied' | 'approval' | 'plan', outcome: 'allow' | 'deny') {
  return buildCallerEvidence({
    ts: 1_000_000,
    phase,
    decisionId,
    principalKey: `hmac-sha384:k1:${'a'.repeat(96)}`,
    role: 'agent',
    tool: 'ping',
    argHash: null,
    outcome,
    rulesFired: [],
    planId: null,
    holdId: null,
    policyHash: POLICY,
    facts: null,
  });
}

/** The decision IDs of the evidence records on disk. */
const decisionsOn = async (path: string): Promise<string[]> =>
  (await recordsOn(path)).flatMap((r) => (r.kind === 'evidence' && 'decisionId' in r.record ? [String(r.record.decisionId)] : []));

describe('supersession on either form of a writer record (1.7 part 1)', () => {
  it.each(FORMS)('the unlocked catch-up a read makes learns of a newer generation from %s, once', async (form) => {
    const s = await shared();
    const a = await s.open(1);
    await newerGeneration(s, form);
    expect(a.store.supersededBy).toBeNull();
    await a.store.catchUp();
    expect(a.superseded).toEqual([2]);
    expect(a.store.supersededBy).toBe(2);
    await a.store.catchUp();
    expect(a.superseded).toEqual([2]);
  });

  it.each(FORMS)("the writer's catch-up under the lock learns of it from %s, not before", async (form) => {
    const s = await shared();
    const a = await s.open(1);
    a.locks.paused = true;
    const queued = a.store.commitQueued({ put: { 'test/k': 1 } });
    // The flush has passed its unlocked catch-up and waits for the lock; only then does the newer generation land.
    await vi.waitFor(() => expect(a.locks.pausedTries).toBeGreaterThan(0));
    await newerGeneration(s, form);
    expect(a.superseded).toEqual([]);
    a.locks.paused = false;
    expect(await queued.durable).toMatchObject(OK);
    expect(a.superseded).toEqual([2]);
    expect(a.store.supersededBy).toBe(2);
  });

  it('two copies of one generation, and a copy with no generation, supersede nothing', async () => {
    const s = await shared();
    const a = await s.open(2);
    await s.open(2);
    const t = await shared();
    const none = await t.open(1, { identity: { ...identityOf(1), generation: null } });
    await newerGeneration(t, 'mcpack/writers', 9);
    await a.store.catchUp();
    await none.store.catchUp();
    expect([a.superseded, none.superseded]).toEqual([[], []]);
  });
});

describe('the fence under the lock (1.7 parts 2 and 3)', () => {
  /** A copy of generation 1 whose flush is queued behind a paused lock, with `batches` queued; then the newer generation lands. */
  async function queuedThenSuperseded(form: WriterForm, batches: Parameters<FileStateStore['commitQueued']>[0][]) {
    const s = await shared();
    const a = await s.open(1);
    a.locks.paused = true;
    const queued = batches.map((batch) => a.store.commitQueued(batch));
    await vi.waitFor(() => expect(a.locks.pausedTries).toBeGreaterThan(0));
    await newerGeneration(s, form);
    a.locks.paused = false;
    const durable = (await Promise.all(queued.map((q) => q.durable))).map((r) => (r.ok ? 'ok' : r.conflict));
    return { s, a, durable };
  }

  it.each(FORMS)('a batch that lets a call run, queued before the copy learnt of the newer generation, fails superseded and is never written (%s)', async (form) => {
    const { s, durable } = await queuedThenSuperseded(form, [
      withRecords({ put: { 'test/k': 1 } }, { evidence: [callerEvidence('dec_authorized', 'authorized', 'allow')] }),
      withRecords({ put: {} }, { evidence: [callerEvidence('dec_completed', 'completed', 'allow')] }),
      withRecords({ put: {} }, { evidence: [callerEvidence('dec_denied', 'denied', 'deny')] }),
      { put: { 'test/plain': 1 } },
    ]);
    expect(durable).toEqual(['superseded', 'ok', 'ok', 'ok']);
    expect(await decisionsOn(s.path)).toEqual(expect.arrayContaining(['dec_completed', 'dec_denied']));
    expect(await decisionsOn(s.path)).not.toContain('dec_authorized');
    expect(stateKeys(await recordsOn(s.path))).not.toContain('test/k');
    expect(stateKeys(await recordsOn(s.path))).toContain('test/plain');
  });

  it.each(FORMS)('a state-writing approval or dead-letter record, and a plan refusal that writes state, fail superseded; evidence-only ones are written (%s)', async (form) => {
    const { s, a, durable } = await queuedThenSuperseded(form, [
      withRecords({ put: { 'test/hold': 2 } }, { evidence: [callerEvidence('dec_deny_state', 'approval', 'deny')] }),
      withRecords({ put: { 'test/dead': 2 } }, { evidence: [callerEvidence('dec_dead_state', 'approval', 'allow')] }),
      withRecords({ put: { 'test/admission': 19 } }, { evidence: [callerEvidence('dec_plan_token', 'plan', 'deny')] }),
      withRecords({ put: {} }, { evidence: [callerEvidence('dec_deny_only', 'approval', 'deny')] }),
      withRecords({ put: {} }, { evidence: [callerEvidence('dec_plan_only', 'plan', 'deny')] }),
    ]);
    expect(durable).toEqual(['superseded', 'superseded', 'superseded', 'ok', 'ok']);
    const decisions = await decisionsOn(s.path);
    expect(decisions).toEqual(expect.arrayContaining(['dec_deny_only', 'dec_plan_only']));
    for (const id of ['dec_deny_state', 'dec_dead_state', 'dec_plan_token']) expect(decisions).not.toContain(id);
    expect(stateKeys(await recordsOn(s.path))).not.toEqual(expect.arrayContaining(['test/hold']));
    // The copy is superseded for good: a batch it queues later fails the same way.
    expect(await a.store.commit(withRecords({ put: {} }, { evidence: [callerEvidence('dec_later', 'authorized', 'allow')] }))).toEqual({
      ok: false,
      conflict: 'superseded',
    });
    expect(a.store.journalMetrics().state).toBe('ok');
  });

  it('a batch that depends on a fenced one fails with it (the cascade), and a copy that is not superseded fences nothing', async () => {
    const s = await shared();
    const a = await s.open(1);
    expect(await a.store.commit(withRecords({ put: { 'test/k': 1 } }, { evidence: [callerEvidence('dec_fine', 'authorized', 'allow')] }))).toEqual(OK);
    a.locks.paused = true;
    const first = a.store.commitQueued(withRecords({ put: { 'test/c': 1 } }, { evidence: [callerEvidence('dec_first', 'authorized', 'allow')] }));
    const second = a.store.commitQueued({ expect: { 'test/c': 0 }, put: { 'test/c': 2 } });
    await vi.waitFor(() => expect(a.locks.pausedTries).toBeGreaterThan(0));
    await newerGeneration(s, 'writer');
    a.locks.paused = false;
    expect(await first.durable).toEqual({ ok: false, conflict: 'superseded' });
    expect(await second.durable).toMatchObject({ ok: false });
    expect(stateKeys(await recordsOn(s.path))).not.toContain('test/c');
  });
});

// ─── Fresh reads, close, the writer ─────────────────────────────────────────

describe('fresh reads and the writer', () => {
  it('getMany: one catch-up for all its keys, none for known ones; what this copy has queued, a deletion included, is said to be queued', async () => {
    const s = await shared();
    const a = await s.open();
    let stats = 0;
    const b = await s.open(1, { stat: (path) => ((stats += 1), nodeJournalStat(path)) });
    expect(await a.store.commit({ put: { old: 1, other: 1 } })).toEqual(OK);
    expect(await a.store.commit({ expect: { now: 0 }, put: { old: null, now: 1 } })).toEqual(OK);
    const read = async (keys: readonly string[], fresh?: boolean) => {
      stats = 0;
      const found = await b.store.getMany(keys, ...(fresh === undefined ? [] : [{ fresh }]));
      return { values: found.map((key) => key.value), queued: found.map((key) => key.queued), stats, versions: found.map((key) => key.version) };
    };
    // A miss catches up without being asked: a stat to see that there is more, one to read it.
    expect(await read(['now', 'old'])).toMatchObject({ values: [1, undefined], stats: 2 });
    expect(await read(['now', 'other'])).toMatchObject({ values: [1, 1], stats: 0 });
    expect(await read(['now', 'other'], true)).toMatchObject({ values: [1, 1], stats: 1 });
    expect(await read(['now', 'other', 'old'], true)).toMatchObject({ values: [1, 1, undefined], queued: [false, false, false], stats: 1 });

    // B's flushes wait: what it queued is read, and may never land.
    b.locks.paused = true;
    const write = b.store.commitQueued({ put: { other: 2 } });
    const removal = b.store.commitQueued({ put: { now: null } });
    const queued = await read(['now', 'other', 'old'], true);
    expect(queued).toMatchObject({ values: [undefined, 2, undefined], queued: [true, true, false] });
    expect([queued.versions[0], queued.versions[1]! < 0, queued.versions[2]]).toEqual([0, true, 0]);
    // Its versions are what a batch that relies on the read expects, an absence included.
    const next = b.store.commitQueued({ expect: { now: queued.versions[0]!, other: queued.versions[1]! }, put: { third: 3 } });
    expect(await next.queued).toEqual(OK);
    b.locks.paused = false;
    for (const commit of [write, removal, next]) expect(await commit.durable).toMatchObject({ ok: true });
    expect(await read(['now', 'other', 'old'], true)).toMatchObject({ values: [undefined, 2, undefined], queued: [false, false, false] });
  });

  it('getMany waits for a view that is being rebuilt from a compacted file', async () => {
    const fault = faultFs();
    const s = await shared();
    const a = await s.open();
    const b = await s.open(1, { fileOps: createFileOps(fault.raw) });
    for (let n = 1; n <= 3; n += 1) expect(await a.store.commit({ put: { [`k${n}`]: n } })).toEqual(OK);
    await b.store.catchUp();
    expect(await a.store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true });
    expect(await a.store.commit({ put: { k1: null, k4: 1 } })).toEqual(OK);
    // Every read of B's rebuild lets another reader in.
    const asked: Promise<readonly KeyRead[]>[] = [];
    fault.before('read', () => void asked.push(b.store.getMany(['k1', 'k4', 'k3'], { fresh: true })));
    await b.store.catchUp();
    fault.before('read', () => undefined);
    expect(asked.length).toBeGreaterThan(1);
    for (const found of await Promise.all(asked.splice(0))) expect(found.map((key) => key.value)).toEqual([undefined, 1, 3]);
  });

  it('a fresh read waits for a catch-up under the lock in progress, joins a queued one, and skips while this copy writes', async () => {
    const fault = faultFs();
    const s = await shared();
    const a = await s.open();
    const b = await s.open(1, { fileOps: createFileOps(fault.raw) });
    expect(await a.store.commit({ put: { x: 1 } })).toEqual(OK);
    // Hold B's catch-up under the lock in its first read.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let inRead!: () => void;
    const reading = new Promise<void>((resolve) => (inRead = resolve));
    let armed = true;
    fault.before('read', async () => {
      if (!armed) return;
      armed = false;
      inRead();
      await held;
    });
    const write = b.store.commitQueued({ put: { y: 2 } });
    await reading;
    let seen: unknown;
    const fresh = b.store.get<number>('x', { fresh: true }).then((got) => (seen = got?.value));
    await ticks();
    expect(seen).toBeUndefined();
    release();
    await fresh;
    expect(seen).toBe(1);
    expect(await write.durable).toEqual(expect.objectContaining({ ok: true }));

    // Two fresh reads at once share one catch-up.
    expect(await a.store.commit({ put: { x: 2 } })).toEqual(OK);
    const both = await Promise.all([b.store.get<number>('x', { fresh: true }), b.store.get<number>('x', { fresh: true })]);
    expect(both.map((got) => got?.value)).toEqual([2, 2]);

    // While B's own batch is being written, a fresh read reads nothing: no other copy can append.
    let fsynced!: () => void;
    const stall = new Promise<void>((resolve) => (fsynced = resolve));
    let inFsync!: () => void;
    const writing = new Promise<void>((resolve) => (inFsync = resolve));
    fault.before('fsync', () => {
      inFsync();
      return stall;
    });
    const pending = b.store.commitQueued({ put: { z: 3 } });
    // B's flush is in its fsync, under the lock: the fresh read finds this copy writing.
    await writing;
    expect((await b.store.get<number>('z', { fresh: true }))?.value).toBe(3);
    fsynced();
    expect(await pending.durable).toEqual(expect.objectContaining({ ok: true }));
  });

  it('close gives up batches a busy write lock keeps from the disk, at closeTimeoutMs', async () => {
    const s = await shared();
    const a = await s.open(1, { closeTimeoutMs: 50 });
    a.locks.paused = true;
    const queued = a.store.commitQueued({ put: { k: 1 } });
    expect(await queued.queued).toEqual(OK);
    // close's bound on timers the test moves (left unset, it would be the 2 s durable wait): still waiting at
    // 49 ms, given up at 50.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldClearNativeTimers: true });
    onTestFinished(() => void vi.useRealTimers());
    let closed = false;
    const closing = a.store.close().then(() => void (closed = true));
    await vi.advanceTimersByTimeAsync(49);
    expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    // The lock's wait sees the abort at its next try.
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    await closing;
    await expect(queued.durable).rejects.toThrow('the write lock stayed busy');
  });

  it("the trusted read path returns exactly what a full decode of the journal's frames does", async () => {
    const { a, b, path } = await pair();
    expect(await a.store.commit({ put: { k: { n: 1, s: 'é' } } })).toEqual(OK);
    expect(await b.store.commit({ put: { l: [1, 2, 3] } })).toEqual(OK);
    await a.store.catchUp();
    const disk = await recordsOn(path);
    expect(await a.store.readAfter(0, { limit: 1_000 })).toEqual(disk);
    expect(await b.store.readAfter(0, { limit: 1_000 })).toEqual(disk);
    // decodeRecord on each frame gives the same objects (the canonical frames are the records' JSON).
    for (const record of disk) {
      const again = decodeRecord(encodeRecord(record));
      expect(again.ok && again.record).toEqual(record);
    }
  });

  it('a contended copy yields one handoff window after a release before taking the write lock again (fairness)', async () => {
    const s = await shared();
    const a = await s.open();
    await a.store.close();
    const recovered = await recover(s.path, createFileOps());
    const fileOps = createFileOps();
    const fd = await fileOps.open(s.path, 'r+');
    cleanups.push(() => fileOps.close(fd).catch(() => undefined));
    // Like a copy at recovery, the writer's clock starts at the journal's highest batch time.
    const clock = createGateClock();
    if (recovered.maxTime !== null) clock.observe(recovered.maxTime);
    // The writer's timer counts its readings, 1/64 ms each (exact in binary). With a window under 1 ms the
    // yield spins on that timer (yieldHandoff), so it shows in the timer's readings: no real time is measured.
    const STEP = 1 / 64;
    const WINDOW = 0.75;
    let readings = 0;
    const timer = (): number => (readings += 1) * STEP;
    const acquiredAt: number[] = [];
    const releasedAt: number[] = [];
    let held = false;
    const lock: WriteLock = {
      strategy: 'test',
      acquire: async () => {
        acquiredAt.push(timer());
        held = true;
        return true;
      },
      release: () => {
        held = false;
        releasedAt.push(timer());
      },
      get held() {
        return held;
      },
      contended: true,
      handoffWindowMs: WINDOW,
      close: async () => undefined,
    };
    const writer = new JournalWriter({
      fileOps,
      cursor: { fd, identity: { dev: 0, ino: 0 }, offset: recovered.bytes, chain: recovered.chain },
      lock,
      writer: 5,
      clock,
      timer,
      beforeWrite: async () => [],
    });
    const outcomes: string[] = [];
    function entry(key: string, then?: () => void): WriterEntry {
      return {
        records: [prepareRecord({ kind: 'state', key, value: 1 }, 'sha384')],
        keys: new Set([key]),
        durable: true,
        decides: false,
        notAfter: undefined,
        bytes: 1024,
        done: () => {
          outcomes.push(key);
          then?.();
        },
        fail: () => void outcomes.push(`failed ${key}`),
      };
    }
    // The second batch is queued as the first lands: the next flush, right after the release.
    let secondDone!: () => void;
    const landed = new Promise<void>((resolve) => (secondDone = resolve));
    writer.enqueue(entry('first', () => writer.enqueue(entry('second', secondDone))));
    await landed;
    expect(outcomes).toEqual(['first', 'second']);
    expect(acquiredAt).toHaveLength(2);
    expect(acquiredAt[1]! - releasedAt[0]!).toBeGreaterThanOrEqual(WINDOW);
    await writer.drain();
  });
});

// ─── wait.ts and the Electron self-check environment ────────────────────────

describe('waiting for locks', () => {
  it("the in-process write lock (an injected provider): taken at once or after busy tries (contended), and false at a deadline, an abort or after close", async () => {
    const table = lockTable();
    const other = table.provider();
    const mine = table.provider();
    const lock = createWriteLock({ locks: mine, dir: '' });
    expect(await lock.acquire()).toBe(true);
    expect(lock.held).toBe(true);
    expect(lock.contended).toBe(false);
    lock.release();
    expect(lock.held).toBe(false);
    expect(other.tryExclusive('write')).toBe(true);
    expect(await lock.acquire({ timeoutMs: 5 })).toBe(false);
    expect(lock.contended).toBe(true);
    const controller = new AbortController();
    const aborted = lock.acquire({ signal: controller.signal });
    controller.abort();
    expect(await aborted).toBe(false);
    const later = lock.acquire();
    setTimeout(() => other.release('write'), 5);
    expect(await later).toBe(true);
    expect(lock.contended).toBe(true);
    await lock.close();
    expect(lock.held).toBe(false);
    await lock.close();
    expect(await lock.acquire()).toBe(false);
    expect(lock.strategy).toBe('in-process');
    // The I-worker's test seam answers only for an I-worker lock.
    expect(busyTriesForTests(lock)).toBeUndefined();
  });

  it("I-worker (D-19-45): the write lock's one connection lives in the worker; the lock module refuses any other opener (RT-17 rule 1)", async () => {
    const dir = await journalDir();
    const locks = await openJournalLocks(dir, { probe: async () => 'blocked' });
    cleanups.push(() => locks.close());
    const file = join(locks.dir, 'write.lock');
    // The lock module holding the write lock can't hand it over.
    expect(locks.tryExclusive('write')).toBe(true);
    expect(() => locks.handOver('write')).toThrow(/release it before handing it over/);
    locks.release('write');
    const lock = createWriteLock({ locks, dir });
    cleanups.push(() => lock.close());
    expect(lock.strategy).toBe('I-worker');
    expect(lock.handoffWindowMs).toBe(0.2);
    // Handed over: the main thread never opens it again, and nothing hands it over twice.
    expect(() => locks.tryExclusive('write')).toThrow(/handed to its worker thread/);
    expect(() => locks.tryShared('write')).toThrow(/handed to its worker thread/);
    expect(() => locks.handOver('write')).toThrow(/already handed over/);
    expect(locks.held('write')).toBeNull();
    locks.release('write');
    // Taken by the worker: another process is refused; the other lock files are the module's as before.
    expect(await lock.acquire()).toBe(true);
    expect(lock.held).toBe(true);
    expect(lock.contended).toBe(false);
    expect(await probeExclusiveInChild(file)).toBe('blocked');
    expect(locks.tryShared('presence')).toBe(true);
    locks.release('presence');
    expect(await probeExclusiveInChild(file)).toBe('blocked');
    if (process.platform === 'linux') {
      // One descriptor of the write lock file in this process: the worker's.
      const fds = readdirSync('/proc/self/fd').filter((fd) => {
        try {
          return realpathSync(join('/proc/self/fd', fd)) === realpathSync(file);
        } catch {
          return false;
        }
      });
      expect(fds).toHaveLength(1);
    }
    lock.release();
    expect(lock.held).toBe(false);
    await vi.waitFor(async () => expect(await probeExclusiveInChild(file)).toBe('acquired'));
    // Its table (RT-17 rule 2) was made inside the first exclusive transaction.
    const { DatabaseSync } = await import('node:sqlite');
    const check = new DatabaseSync(file, { readOnly: true });
    expect(check.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'lock'").get()).toEqual({ n: 1 });
    check.close();
    await lock.close();
    await expect(probeExclusiveInChild(file)).resolves.toBe('acquired');
    expect(await lock.acquire()).toBe(false);
  });

  it("I-worker (21A-fix1): the hand-over lasts until the worker's thread exits: a second worker is refused while one lives, held or not; after its exit (a close or a failure) the next worker takes the file, one descriptor at a time", async () => {
    const dir = await journalDir();
    const locks = await openJournalLocks(dir, { probe: async () => 'blocked' });
    cleanups.push(() => locks.close());
    const file = join(locks.dir, 'write.lock');
    /** This process's descriptors of the write lock file (Linux: /proc/self/fd); elsewhere nothing is checked. */
    const expectDescriptors = (n: number): void => {
      if (process.platform !== 'linux') return;
      const target = realpathSync(file);
      const fds = readdirSync('/proc/self/fd').filter((fd) => {
        try {
          return realpathSync(join('/proc/self/fd', fd)) === target;
        } catch {
          return false;
        }
      });
      expect(fds).toHaveLength(n);
    };
    // Nothing handed over: nothing to hand back.
    expect(() => locks.handBack('write')).toThrow(/isn't handed over/);
    const first = createWriteLock({ locks, dir });
    cleanups.push(() => first.close());
    expect(await first.acquire()).toBe(true);
    // While its worker lives the guard holds, whether the worker holds the lock or not.
    expect(() => createWriteLock({ locks, dir })).toThrow(/already handed over/);
    first.release();
    expect(() => locks.handOver('write')).toThrow(/already handed over/);
    expectDescriptors(1);
    await first.close();
    // Its thread exited, its connection with it: nothing in this process has the file open, and the lock is free.
    expectDescriptors(0);
    expect(await probeExclusiveInChild(file)).toBe('acquired');
    const second = createWriteLock({ locks, dir });
    cleanups.push(() => second.close());
    expect(await second.acquire()).toBe(true);
    expect(await probeExclusiveInChild(file)).toBe('blocked');
    expectDescriptors(1);
    expect(() => createWriteLock({ locks, dir })).toThrow(/already handed over/);
    second.release();
    await second.close();
    expectDescriptors(0);
    // A worker that fails (a lock file in WAL mode) exits, and hands the file back as it does.
    const { DatabaseSync } = await import('node:sqlite');
    const wal = new DatabaseSync(file);
    wal.exec('PRAGMA journal_mode = WAL');
    wal.close();
    const failing = createWriteLock({ locks, dir });
    cleanups.push(() => failing.close());
    await expect(failing.acquire()).rejects.toThrow(/WAL mode/);
    await failing.close();
    expectDescriptors(0);
    const after = createWriteLock({ locks, dir });
    cleanups.push(() => after.close());
    await expect(after.acquire()).rejects.toThrow(/WAL mode/);
    await after.close();
    // After close the lock files hand nothing back.
    locks.close();
    expect(() => locks.handBack('write')).not.toThrow();
  });

  it("I-worker: the process's end: one `exit` listener for every lock, none once the last is closed; SIGKILL only between an acquisition and its release", async () => {
    const listeners = (): number => process.listenerCount('exit') + process.listenerCount('uncaughtExceptionMonitor');
    const before = listeners();
    const opened = async (): Promise<WriteLock> => {
      const dir = await journalDir();
      const locks = await openJournalLocks(dir, { probe: async () => 'blocked' });
      cleanups.push(() => locks.close());
      const lock = createWriteLock({ locks, dir });
      cleanups.push(() => lock.close());
      return lock;
    };
    const first = await opened();
    const second = await opened();
    expect(listeners()).toBe(before + 2);
    const atExit = process.listeners('exit').at(-1) as (code: number) => void;
    const atError = process.listeners('uncaughtExceptionMonitor').at(-1) as (error: Error) => void;

    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    cleanups.push(() => void vi.restoreAllMocks());
    /** What the process's end with exit code 3 did: the signals it sent itself, and what it printed. */
    const end = (): unknown => {
      atExit(3);
      const did = [kill.mock.calls, said.mock.calls.flat()].map((calls) => [...calls]);
      kill.mockClear();
      said.mockClear();
      return did;
    };
    const SIGKILLED = [[process.pid, 'SIGKILL']];
    expect(end()).toEqual([[], []]);
    expect(await second.acquire()).toBe(true);
    expect(end()).toEqual([SIGKILLED, [endedHoldingLine(3)]]);
    // At once, whatever the worker has done of the release by now.
    second.release();
    expect(end()).toEqual([[], []]);

    // An error that a listener handles isn't what ends the process. One that nothing handles is printed before the signal.
    expect(await first.acquire()).toBe(true);
    const handler = (): void => undefined;
    const others = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException').on('uncaughtException', handler);
    try {
      atError(new Error('handled'));
      expect(end()).toEqual([SIGKILLED, [endedHoldingLine(3)]]);
      process.off('uncaughtException', handler);
      const fault = new Error('a fault in the program');
      atError(fault);
      expect(end()).toEqual([SIGKILLED, [fault, endedHoldingLine(3)]]);
    } finally {
      process.off('uncaughtException', handler);
      for (const other of others) process.on('uncaughtException', other);
    }

    // The first process of a container: another program in its place, and never an abort.
    const changed = (['pid', 'platform', 'execPath', 'execve'] as const).map((name) => [name, Object.getOwnPropertyDescriptor(process, name)] as const);
    const set = (name: (typeof changed)[number][0], value: unknown): void => void Object.defineProperty(process, name, { value, configurable: true, writable: true, enumerable: true });
    const abort = vi.spyOn(process, 'abort').mockReturnValue(undefined as never);
    const execve = vi.fn();
    const { execPath } = process;
    try {
      set('platform', 'linux');
      set('execve', undefined);
      expect(firstProcessWarning()).toBeUndefined();
      set('pid', 1);
      expect(firstProcessWarning()).toBe(
        `MCPack: warning: the gate is the first process of its container (PID 1), and on Node ${process.version} MCPack can't keep the journal's write lock to the end of a write if the program exits during it. ` +
          'Start the container with an init (docker run --init), or use Node 22.15 or later.',
      );
      expect(end()).toEqual([[], []]);
      set('execve', execve);
      // A single-file program: `execPath` is the program, which would start again.
      sea.is = true;
      expect(firstProcessWarning()).toBe(
        "MCPack: warning: the gate is the first process of its container (PID 1), and as a single-file program MCPack can't keep the journal's write lock to the end of a write if the program exits during it. " +
          'Start the container with an init (docker run --init).',
      );
      expect(end()).toEqual([[], []]);
      expect(execve).not.toHaveBeenCalled();
      sea.is = false;
      expect(firstProcessWarning()).toBeUndefined();
      expect(end()).toEqual([[], [expect.any(Error), endedHoldingLine(3, true)]]);
      expect(execve.mock.calls).toEqual([[execPath, [execPath, '-e', 'process.exit(3)'], {}]]);
      set('execPath', join(tmpdir(), 'no-such-node'));
      expect(end()).toEqual([[], []]);
      expect(execve).toHaveBeenCalledTimes(1);
      expect(abort).not.toHaveBeenCalled();
    } finally {
      sea.is = false;
      for (const [name, was] of changed) {
        if (was === undefined) Reflect.deleteProperty(process, name);
        else Object.defineProperty(process, name, was);
      }
    }

    // A log that throws doesn't keep the signal back.
    said.mockImplementation(() => {
      throw new Error('no stderr');
    });
    expect(() => atExit(3)).toThrow('no stderr');
    expect(kill.mock.calls).toEqual(SIGKILLED);

    await first.close();
    expect(listeners()).toBe(before + 2);
    await second.close();
    expect(listeners()).toBe(before);
  });

  it('I-worker: a busy lock waits, times out, aborts and gives back a lock taken after the abort; a contended acquisition says so; close mid-wait', async () => {
    const dir = await journalDir();
    const locks = await openJournalLocks(dir, { probe: async () => 'blocked' });
    cleanups.push(() => locks.close());
    const file = join(locks.dir, 'write.lock');
    const lock = createWriteLock({ locks, dir });
    cleanups.push(() => lock.close());
    expect(await lock.acquire()).toBe(true);
    lock.release();
    await vi.waitFor(async () => expect(await probeExclusiveInChild(file)).toBe('acquired'));
    const other = await holdInChild(file);
    expect(await lock.acquire({ timeoutMs: 30 })).toBe(false);
    const controller = new AbortController();
    const aborted = lock.acquire({ signal: controller.signal });
    await triedWhileHeld(lock);
    controller.abort();
    expect(await aborted).toBe(false);
    // Abandoned, the worker stops trying: once the other process lets go, this one holds nothing.
    const waiting = lock.acquire();
    // The worker tried while the other process held the lock (the test seam), so the acquisition is contended.
    await triedWhileHeld(lock);
    await other.release();
    expect(await waiting).toBe(true);
    expect(lock.contended).toBe(true);
    lock.release();
    await vi.waitFor(async () => expect(await probeExclusiveInChild(file)).toBe('acquired'));
    // Close while an acquisition waits: it answers false, and the worker leaves no lock.
    const again = await holdInChild(file);
    const pending = lock.acquire();
    await triedWhileHeld(lock);
    await lock.close();
    expect(await pending).toBe(false);
    await again.release();
    expect(await probeExclusiveInChild(file)).toBe('acquired');
  });

  it('I-worker: close right after a release never hangs (the worker never clears a CLOSE it was sent meanwhile)', async () => {
    // One journal directory for the 20 rounds: making one (its fsyncs) cost most of a round on a slow disk.
    // Each round still opens the lock files, starts a fresh worker, and closes it right after a release.
    const dir = await journalDir();
    for (let i = 0; i < 20; i += 1) {
      const locks = await openJournalLocks(dir, { probe: async () => 'blocked' });
      const lock = createWriteLock({ locks, dir });
      expect(await lock.acquire()).toBe(true);
      lock.release();
      await lock.close();
      locks.close();
      expect(await lock.acquire()).toBe(false);
    }
  });

  it('I-worker: a write lock file in WAL mode is refused, and so is every acquisition', async () => {
    const dir = await journalDir();
    const locks = await openJournalLocks(dir, { probe: async () => 'blocked' });
    cleanups.push(() => locks.close());
    const { DatabaseSync } = await import('node:sqlite');
    const wal = new DatabaseSync(join(locks.dir, 'write.lock'));
    wal.exec('PRAGMA journal_mode = WAL');
    wal.close();
    const lock = createWriteLock({ locks, dir });
    cleanups.push(() => lock.close());
    await expect(lock.acquire()).rejects.toThrow(/WAL mode/);
    await expect(lock.acquire()).rejects.toThrow(/WAL mode/);
  });

  it("I-worker: a failed worker's reason is named when the main thread sees the failed state before the worker's message", async () => {
    const dir = await journalDir();
    const locks = await openJournalLocks(dir, { probe: async () => 'blocked' });
    cleanups.push(() => locks.close());
    const { DatabaseSync } = await import('node:sqlite');
    const wal = new DatabaseSync(join(locks.dir, 'write.lock'));
    wal.exec('PRAGMA journal_mode = WAL');
    wal.close();
    // The worker's error message never arrives, so only the failed state can be seen (the order CI hit: the
    // reason was lost from the error and from the operator's log line).
    const lock = createWriteLock({ locks, dir, withholdErrorMessagesForTests: true });
    cleanups.push(() => lock.close());
    await expect(lock.acquire()).rejects.toThrow(/WAL mode/);
    await expect(lock.acquire()).rejects.toThrow(/WAL mode/);
  });

  it('a file store over the real lock files writes through I-worker, and its close stops the worker', async () => {
    const dir = await journalDir();
    const locks = await openJournalLocks(dir, { probe: async () => 'blocked' });
    cleanups.push(() => locks.close());
    const store = createFileStateStore({ durableWaitTimeoutMs: 30_000, dir, fileOps: createFileOps(), locks, setting: SETTING, identity: identityOf(1), policyHash: POLICY });
    cleanups.push(() => store.close());
    await store.open();
    expect(await store.commit({ put: { k: 1 } })).toEqual(OK);
    expect(() => locks.tryExclusive('write')).toThrow(/handed to its worker thread/);
    await store.close();
    expect(await probeExclusiveInChild(join(locks.dir, 'write.lock'))).toBe('acquired');
  });

  it('waitForLock retries until taken or the deadline; yieldHandoff waits about its window', async () => {
    let n = 0;
    // On a timer the test controls: a timer that stands still never reaches the deadline; one that moves
    // 1 ms a reading reaches it after a fixed number of tries.
    expect(await waitForLock(() => (n += 1) > 3, { timeoutMs: 1, stepMs: 1, timer: () => 0 })).toBe(true);
    expect(n).toBe(4);
    let ms = 0;
    let tries = 0;
    expect(await waitForLock(() => ((tries += 1), false), { timeoutMs: 5, stepMs: 1, timer: () => (ms += 1) })).toBe(false);
    expect(tries).toBe(5);
    let t = 0;
    const clock = (): number => (t += 0.1);
    await yieldHandoff(0.5, clock);
    expect(t).toBeGreaterThanOrEqual(0.5);
    await yieldHandoff(0);
    const start = performance.now();
    await yieldHandoff(10);
    expect(performance.now() - start).toBeGreaterThanOrEqual(8);
  });

  it('the self-check child runs as Node in an Electron host (ELECTRON_RUN_AS_NODE=1), and inherits the environment elsewhere', async () => {
    expect(probeChildEnv({ ...process.versions }, { A: '1' })).toBeUndefined();
    expect(probeChildEnv({ ...process.versions, electron: '33.2.0' }, { A: '1' })).toEqual({ A: '1', ELECTRON_RUN_AS_NODE: '1' });
    expect(probeChildEnv()).toBeUndefined();
    // The probe still answers with the stubbed host: Node ignores the variable.
    const dir = await journalDir();
    const locks = await openJournalLocks(dir, { probe: async () => 'blocked' });
    cleanups.push(() => locks.close());
    expect(locks.tryShared('presence')).toBe(true);
    const file = join(locks.dir, 'presence.lock');
    expect(await probeExclusiveInChild(file, { versions: { ...process.versions, electron: '33.2.0' } })).toBe('blocked');
    locks.release('presence');
    expect(await probeExclusiveInChild(file, { versions: { ...process.versions, electron: '33.2.0' }, env: { ...process.env } })).toBe('acquired');
  });
});

// ─── Fairness and the lost gap ──────────────────────────────────────────────

describe('the fairness yield and the lost gap', () => {
  it('a lone copy never yields; once another copy wrote within OTHERS_ACTIVE_MS (gate clock), back-to-back flushes yield one window', async () => {
    const fault = faultFs();
    const s = await shared();
    const locks = s.table.provider();
    const inner = inProcessWriteLock(locks);
    // Both copies on one gate clock the test moves: whether another copy is active is read from it alone.
    const gate = manualClock();
    // The measurements' timer counts its readings, 1/64 ms each (exact in binary). With a window under 1 ms
    // a yield spins on that timer (yieldHandoff), so it shows as a lock wait of at least the window: no real
    // time is measured, and none is waited out.
    const STEP = 1 / 64;
    const WINDOW = 0.75;
    let readings = 0;
    const timer = (): number => (readings += 1) * STEP;
    // The in-process lock with no busy tries of its own: only "another copy active" can make it yield.
    const lock: WriteLock = {
      strategy: 'probe',
      acquire: (options) => inner.acquire(options),
      release: () => inner.release(),
      get held() {
        return inner.held;
      },
      contended: false,
      handoffWindowMs: WINDOW,
      close: () => inner.close(),
    };
    const lockWaits: number[] = [];
    const a = createFileStateStore({
      durableWaitTimeoutMs: 30_000,
      dir: s.dir,
      fileOps: createFileOps(fault.raw),
      locks,
      writeLock: lock,
      setting: SETTING,
      identity: identityOf(1),
      policyHash: POLICY,
      clock: gate.clock,
      timer,
      flushStamps: (waitStart, acquired) => void lockWaits.push(acquired - waitStart),
    });
    cleanups.push(() => a.close());
    await a.open();
    // Each fsync queues the next batch, so every flush follows the last one back to back.
    let next: (() => void) | undefined;
    fault.before('fsync', () => next?.());
    /** Four flushes back to back; the lock waits of the last three, each right after a release. */
    const backToBack = async (prefix: string): Promise<number[]> => {
      lockWaits.length = 0;
      let left = 3;
      const results: Promise<unknown>[] = [];
      let queuedAll!: () => void;
      const allQueued = new Promise<void>((resolve) => (queuedAll = resolve));
      next = () => {
        if (left === 0) return;
        results.push(a.commitQueued({ put: { [`${prefix}${(left -= 1)}`]: 1 } }).durable);
        if (left === 0) queuedAll();
      };
      results.push(a.commitQueued({ put: { [`${prefix}first`]: 1 } }).durable);
      await allQueued;
      await Promise.all(results);
      next = undefined;
      expect(lockWaits).toHaveLength(4);
      return lockWaits.slice(1);
    };
    // Alone: the lock is taken at the timer's next reading, never after a window.
    const alone = await backToBack('alone-');
    expect(Math.max(...alone)).toBeLessThan(WINDOW);
    // Another copy writes, and this one catches up on it: it is active for OTHERS_ACTIVE_MS on the gate clock.
    expect(OTHERS_ACTIVE_MS).toBe(5_000);
    const b = await s.open(1, { clock: gate.clock });
    expect(await b.store.commit({ put: { other: 1 } })).toEqual(OK);
    await a.catchUp();
    const shared_ = await backToBack('shared-');
    expect(Math.min(...shared_)).toBeGreaterThanOrEqual(WINDOW);
    // OTHERS_ACTIVE_MS later on the gate clock, with no other write since, the copy is alone again.
    gate.set(1_000_000 + OTHERS_ACTIVE_MS);
    const later = await backToBack('later-');
    expect(Math.max(...later)).toBeLessThan(WINDOW);
  });

  it('a gap record a crash lost (a copy cut a torn tail into quarantine and died before writing it) is written by the next copy to write, once', async () => {
    const { a, b, dir, path } = await pair();
    expect(await a.store.commit({ put: { k: 1 } })).toEqual(OK);
    await b.store.catchUp();
    const head = (await inspectJournal(path, createFileOps())).headSeq;
    // What the dead copy left: the cut bytes in quarantine, the journal ending where the cut was, no gap record.
    mkdirSync(join(dir, 'quarantine'), { recursive: true, mode: 0o700 });
    const name = `torn-${head + 1}-${Date.now()}.bin`;
    writeFileSync(join(dir, 'quarantine', name), Buffer.alloc(100, 1));
    expect(await b.store.commit({ put: { m: 1 } })).toEqual(OK);
    const gaps = (records: JournalRecord[]) => records.filter((r) => r.kind === 'evidence' && r.record.phase === 'gap');
    let records = await recordsOn(path);
    expect(gaps(records)).toHaveLength(1);
    expect(gaps(records)[0]).toMatchObject({ record: { cause: 'torn_tail', lastGoodSeq: head, discardedBytes: 100, quarantineFile: `quarantine/${name}` } });
    expect(records[records.indexOf(gaps(records)[0]!) + 1]).toMatchObject({ kind: 'state', key: 'm' });
    expect(b.gaps).toBe(1);
    // Once: neither copy writes it again.
    expect(await a.store.commit({ put: { n: 1 } })).toEqual(OK);
    expect(await b.store.commit({ put: { o: 1 } })).toEqual(OK);
    records = await recordsOn(path);
    expect(gaps(records)).toHaveLength(1);
    expect(a.gaps).toBe(0);
  });
});

// ─── More failure and stop paths ────────────────────────────────────────────

describe('catch-up: failures under the lock, stop conditions, re-validation', () => {
  it('under the lock: an unreadable journal (a fresh read waiting on it resolves), a shrunk file, and a damaged replacement file fail the copy', async () => {
    // Unreadable, with a fresh read waiting on the locked catch-up.
    const fault = faultFs();
    const s = await shared();
    const a = await s.open();
    const b = await s.open(1, { fileOps: createFileOps(fault.raw) });
    expect(await a.store.commit({ put: { x: 1 } })).toEqual(OK);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let armed = true;
    fault.before('read', async () => {
      if (!armed) return;
      armed = false;
      await held;
      throw Object.assign(new Error('EIO: injected fault, read'), { code: 'EIO' });
    });
    const write = b.store.commitQueued({ put: { y: 2 } });
    await vi.waitFor(() => expect(armed).toBe(false));
    const fresh = b.store.get('x', { fresh: true });
    release();
    expect(await fresh).toBeUndefined();
    const error = await write.durable.catch((e: unknown) => e);
    expect((error as JournalFailedError).failure.code).toBe('JOURNAL_UNREADABLE');
    expect(b.logs[0]).toContain('reading the journal failed');
    expect(b.locks.held('write')).toBe('exclusive');
    // A commit with onQueued on the failed store rejects (the queued phase rejects too).
    await expect(b.store.commit({ put: { z: 1 } }, { onQueued: () => undefined })).rejects.toBeInstanceOf(JournalFailedError);

    // Shrunk, met under the lock; the default operator log is console.error.
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const t = await shared();
    const c = await t.open(1, { log: undefined });
    expect(await c.store.commit({ put: { k: 1 } })).toEqual(OK);
    truncateSync(t.path, statSync(t.path).size - 10);
    expect(((await c.store.commit({ put: { k: 2 } }).catch((e: unknown) => e)) as JournalFailedError).failure.code).toBe('JOURNAL_SHRANK');
    expect(errors).toHaveBeenCalledWith(expect.stringContaining(`writer ${c.store.writerNumber}`));

    // A replacement file that is damaged: refused under the lock and in a fresh read.
    const u = await shared();
    const d = await u.open();
    const e = await u.open();
    expect(await d.store.commit({ put: { k: 1 } })).toEqual(OK);
    copyFileSync(u.path, `${u.path}.new`);
    await appendForged(`${u.path}.new`, 99, (seq) => [
      encodeRecord({ v: 0, kind: 'state', seq, prev: `sha384:${'0'.repeat(96)}`, hash: `sha384:${'1'.repeat(96)}`, key: 'k', value: 9 } as unknown as JournalRecord),
    ]);
    renameSync(`${u.path}.new`, u.path);
    expect(((await d.store.commit({ put: { k: 2 } }).catch((x: unknown) => x)) as JournalFailedError).failure.code).toBe('JOURNAL_DAMAGED');
    await e.store.catchUp();
    expect(e.store.journalMetrics().state).toBe('failed');
  });

  it('a copy that fails in a fresh read while its flush waits for the lock keeps the lock once it has it', async () => {
    const s = await shared();
    const a = await s.open();
    a.locks.paused = true;
    const queued = a.store.commitQueued({ put: { k: 1 } });
    // Queued: its flush has started, and waits for the paused lock.
    expect(await queued.queued).toEqual(OK);
    await appendForged(s.path, 99, (seq) => [
      encodeRecord({ v: 0, kind: 'state', seq, prev: `sha384:${'0'.repeat(96)}`, hash: `sha384:${'1'.repeat(96)}`, key: 'k', value: 9 } as unknown as JournalRecord),
    ]);
    await a.store.catchUp();
    await expect(queued.durable).rejects.toBeInstanceOf(JournalFailedError);
    a.locks.paused = false;
    await vi.waitFor(() => expect(a.locks.held('write')).toBe('exclusive'));
  });

  it('a fresh read stops before bytes that are not a complete batch yet (no header, a payload failing its checksum), and a queued fresh read finds nothing more', async () => {
    const fault = faultFs();
    const s = await shared();
    const a = await s.open();
    const b = await s.open(1, { fileOps: createFileOps(fault.raw) });
    expect(await a.store.commit({ put: { x: 1 } })).toEqual(OK);
    // Two fresh reads, the second queued behind the first, which is held in its read.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let armed = true;
    fault.before('read', async () => {
      if (!armed) return;
      armed = false;
      await held;
    });
    const first = b.store.get<number>('x', { fresh: true });
    await vi.waitFor(() => expect(armed).toBe(false));
    const second = b.store.get<number>('x', { fresh: true });
    release();
    expect([(await first)?.value, (await second)?.value]).toEqual([1, 1]);

    const size = statSync(s.path).size;
    appendFileSync(s.path, Buffer.alloc(64, 0x41));
    expect((await b.store.get<number>('x', { fresh: true }))?.value).toBe(1);
    truncateSync(s.path, size);
    const head = (await inspectJournal(s.path, createFileOps())).headSeq;
    const batch = Buffer.from(encodeBatch({ writer: 9, firstSeq: head + 1, time: Date.now(), frames: [Buffer.from('{"v":0}')] }));
    batch[batch.length - 2] ^= 0xff;
    appendFileSync(s.path, batch);
    expect((await b.store.get<number>('x', { fresh: true }))?.value).toBe(1);
    expect(b.store.journalMetrics().state).toBe('ok');
    truncateSync(s.path, size);
  });

  it("a queued batch's expect on an outbox key another copy wrote, or on a key it deleted, is stale at the flush", async () => {
    const { a, b } = await pair();
    expect(await a.store.commit({ put: { k: 1 } })).toEqual(OK);
    await b.store.catchUp();
    const event = sampleEvent('ev_shared');
    const key = outboxKey(event);
    b.locks.paused = true;
    const onOutbox = b.store.commitQueued({ expect: { [key]: 0 }, put: { [key]: event } });
    const onDeleted = b.store.commitQueued({ expect: { k: (await b.store.get('k'))!.version }, put: { k: 2 } });
    // Both accepted at queue time before A writes: they go stale at B's flush, under the lock.
    expect(await Promise.all([onOutbox.queued, onDeleted.queued])).toEqual([OK, OK]);
    expect(await a.store.commit({ expect: { [key]: 0 }, put: { [key]: event } })).toEqual(OK);
    expect(await a.store.commit({ expect: { k: (await a.store.get('k'))!.version }, put: { k: null } })).toEqual(OK);
    b.locks.paused = false;
    expect(await onOutbox.durable).toEqual({ ok: false, conflict: `version:${key}` });
    expect(await onDeleted.durable).toEqual({ ok: false, conflict: 'version:k' });
    expect(b.store.journalMetrics().conflicts.crossCopy).toBe(2);
  });

  it('the trusted read refuses a frame that parses but is no record envelope', async () => {
    const s = await shared();
    const a = await s.open();
    const offset = statSync(s.path).size;
    const evidence = sampleEvidence('dec_trusted');
    expect(await a.store.commit(withRecords({ put: {} }, { evidence: [evidence] }))).toEqual(OK);
    const seq = a.store.headSeq;
    for (const frame of ['{"x":1}', '{"v":0,"kind":"evidence","record":1}']) {
      const fd = openSync(s.path, 'r+');
      writeSync(fd, encodeBatch({ writer: a.store.writerNumber!, firstSeq: seq, time: 1, frames: [Buffer.from(frame)] }), 0, undefined, offset);
      closeSync(fd);
      await expect(a.store.readAfter(seq - 1)).rejects.toThrow('a durable journal record no longer decodes');
      await expect(a.store.get(evidenceKey(evidence))).rejects.toThrow("doesn't decode");
    }
  });

  it("a draining copy's forwarding store refuses what would start something, and passes the rest", async () => {
    const committed: unknown[] = [];
    const slot: JournalSlot = {
      store: { commit: async (batch: unknown) => (committed.push(batch), { ok: true }) } as unknown as FileStateStore,
      draining: { done: Promise.resolve() },
    };
    const buffer = new EvidenceBuffer({ limitBytes: 1 << 30 });
    const store = journalSlotStore(slot, createGateClock(), buffer);
    // An `authorized` record lets a call run: ordinary (19-09), so refused while draining; state alone passes.
    expect(await store.commit({ put: { [`${EVIDENCE_PREFIX}dec_drain`]: { phase: 'authorized', outcome: 'allow' } } })).toEqual({
      ok: false,
      conflict: 'superseded',
    });
    // 21A-04 (1.7 part 3): an approver's decision that writes state is fenced, whatever its outcome; one that only records a refusal isn't.
    expect(await store.commit({ put: { 'holds/h': { s: 1 }, [`${EVIDENCE_PREFIX}dec_deny`]: { phase: 'approval', outcome: 'deny' } } })).toEqual({
      ok: false,
      conflict: 'superseded',
    });
    expect(await store.commit({ put: { [`${EVIDENCE_PREFIX}dec_refused`]: { phase: 'approval', outcome: 'deny' } } })).toEqual({ ok: true });
    expect(await store.commit({ put: { k: 1 } })).toEqual({ ok: true });
    expect(committed).toHaveLength(2);
  });

  it('yieldHandoff below a millisecond spins on the default clock', async () => {
    const start = performance.now();
    await yieldHandoff(0.3);
    expect(performance.now() - start).toBeGreaterThanOrEqual(0.3);
  });
});

describe('copies starting at the same moment', () => {
  it("two copies' startup fsync probes in one journal directory both finish (one may remove the shared scratch file first)", async () => {
    const dir = await journalDir();
    const results = await Promise.all(
      Array.from({ length: 4 }, () => probeFsync(dir, { fileOps: createFileOps(), mode: 'startup', warn: () => undefined })),
    );
    for (const result of results) expect(result?.samples).toBeGreaterThan(0);
    expect(existsSync(join(dir, 'fsync-probe.tmp'))).toBe(false);
  });
});

// ─── Two served copies ───────────────────────────────────────────────────────

const RULEBOOK: Rulebook = {
  version: 1,
  tools: { ping: { needsPlan: false } },
  planApproverRole: 'approver',
  planCaps: { '*': { tools: {}, maxExpiresInSeconds: 86_400 } },
} as Rulebook;

interface Served {
  /** Pings that reached the tool. */
  entered(): number;
  /** The next pings wait until {@link release}; resolves once one is waiting. */
  hold(): Promise<void>;
  release(): void;
  start(generation: number, io?: JournalIo, log?: string[]): Promise<Assembled>;
}

/** Served build-mode copies of one deployment, in process, on one journal (one lock table for all of them). */
async function servedDeployment(): Promise<Served> {
  const root = await tempRoot('mcpack-cu-served-');
  const table = lockTable();
  const k = (id: string) => ({ active: { id, key: randomBytes(32) } });
  const keys: DeploymentKeysConfig = { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k('p1') };
  let gate: { readonly promise: Promise<void>; readonly resolve: () => void; readonly reached: () => void } | null = null;
  let entered = 0;
  const tools = (): BuildToolDefinition[] => [
    {
      name: 'ping',
      description: 'Ping',
      inputSchema: { type: 'object' },
      handler: async () => {
        entered += 1;
        if (gate !== null) {
          gate.reached();
          await gate.promise;
        }
        return 'pong';
      },
    },
  ];
  let n = 0;
  return {
    entered: () => entered,
    hold() {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => (resolve = r));
      let reached!: () => void;
      const inHandler = new Promise<void>((r) => (reached = r));
      gate = { promise, resolve, reached };
      return inHandler;
    },
    release() {
      gate?.resolve();
      gate = null;
    },
    async start(generation, io = {}, log) {
      n += 1;
      const file = join(root, `manifest-${n}.json`);
      writeFileSync(
        file,
        JSON.stringify({
          mcpackManifest: 1,
          deployment: { id: 'cu-test', generation },
          evidence: { profile: 'facts' },
          hooks: {},
          rulebook: RULEBOOK,
          tools: tools().map((tool) => manifestToolEntry(tool, 'local')),
        }),
      );
      const config: MCPackConfig = {
        roles: { agent: { tools: '*' }, approver: { tools: '*' } },
        defaultRole: 'agent',
        keys,
        manifest: { file, hash: loadManifest(file).hash },
        journal: { dir: join(root, 'journal'), fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 },
      };
      const built = createBuildBackend(tools());
      const assembled = assembleEnforcing(config, {
        // A backend with close, as wrap and proxy mode have.
        backend: { call: (name, args, ctx) => built.backend.call(name, args, ctx), close: async () => undefined },
        toolDefinitions: built.toolDefinitions,
        serverInfo: { name: 'cu-test', version: '1.0.0' },
        // A drained copy never exits the test process: exit is a no-op unless the test passes its own.
        journalIo: { allowTmpfsForTests: true, locks: table.provider(), exit: () => undefined, ...io },
        evidenceIo: { log: (line) => void log?.push(line) },
      });
      const started = await startAssembled(assembled);
      cleanups.push(async () => {
        started.handle.destroy();
        await started.journal?.close();
      });
      return started;
    },
  };
}

const textOf = (result: { content?: unknown }): string =>
  ((result.content as { type: string; text?: string }[] | undefined) ?? []).map((c) => c.text ?? '').join('');

describe('two served copies on one journal', () => {
  it("each copy's analytics count the calls another copy served, once caught up (19-11's applyJournal)", async () => {
    const d = await servedDeployment();
    const a = await d.start(1);
    const b = await d.start(1);
    const signal = new AbortController().signal;
    expect(textOf(await b.gate.callTool(b.stdioPrincipal, 'ping', {}, signal))).toBe('pong');
    expect(textOf(await a.gate.callTool(a.stdioPrincipal, 'ping', {}, signal))).toBe('pong');
    // Each completion is queued (durable: false) when its call answers: a durable write behind it on each copy
    // brings it to the disk in the same flush. Then each copy catches up on the other's.
    expect(await a.journal!.store()!.commit({ put: { 'test/flush-a': 1 } })).toEqual({ ok: true });
    expect(await b.journal!.store()!.commit({ put: { 'test/flush-b': 1 } })).toEqual({ ok: true });
    await a.journal!.store()!.catchUp();
    await b.journal!.store()!.catchUp();
    const calls = (s: Assembled): number => s.engine.analyticsView.events().filter((e) => e.type === 'call').length;
    // Each copy counts its own call and the other's, once.
    expect([calls(a), calls(b)]).toEqual([2, 2]);
    // A torn tail a dead writer left, repaired by A's next write under the lock, counts as a gap record (§8).
    const path = join(a.journal!.config.dir, 'journal');
    const head = (await inspectJournal(path, createFileOps())).headSeq;
    const whole = encodeBatch({ writer: 9, firstSeq: head + 1, time: Date.now(), frames: [Buffer.from('{"v":0}')] });
    appendFileSync(path, whole.subarray(0, whole.length - 3));
    expect(textOf(await a.gate.callTool(a.stdioPrincipal, 'ping', {}, signal))).toBe('pong');
    expect(a.handle.metrics().evidence?.gapRecords).toBe(1);
  });

  it('T-M5 in process: a copy that reads a higher generation refuses new gated calls and decisions, finishes its run in flight, then exits', async () => {
    const d = await servedDeployment();
    const exits: number[] = [];
    let exited!: () => void;
    const exitedOnce = new Promise<void>((resolve) => (exited = resolve));
    const log: string[] = [];
    const a = await d.start(1, { exit: (code) => void (exits.push(code), exited()), drainPollMs: 5 }, log);
    const signal = new AbortController().signal;
    // A call in flight on A: its tool waits.
    const inHandler = d.hold();
    const inFlight = a.gate.callTool(a.stdioPrincipal, 'ping', {}, signal);
    await inHandler;
    expect(d.entered()).toBe(1);
    // Generation 2 starts beside it; A reads its writer record.
    const b = await d.start(2);
    await a.journal!.store()!.catchUp();
    expect(log).toContain(drainingLine(2, 1, 1));
    // New gated calls get the generic refusal; decisions get journal_unavailable.
    const refused = await a.gate.callTool(a.stdioPrincipal, 'ping', {}, signal);
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/^Refused\. \(decision dec_/);
    const decided = await a.handle.approvals.decide(a.stdioPrincipal!, 'hold_x', { decision: 'approve', statementDigest: `sha384:${'0'.repeat(96)}` as const });
    expect(decided).toEqual({ ok: false, reason: 'journal_unavailable' });
    expect(await a.handle.approvals.act(a.stdioPrincipal!, 'hold_x', { action: 'settle_done', executionId: 'ex_x' } as never)).toEqual({
      ok: false,
      reason: 'journal_unavailable',
    });
    // 19-12 (T-M10, reads form): reads carry authority, so a draining copy refuses them too (the API's 503).
    // A still higher generation starts no second drain.
    await expect(a.handle.approvals.deadLetters(a.stdioPrincipal!)).rejects.toThrow(SUPERSEDED_READ);
    await expect(a.handle.approvals.deadLetter(a.stdioPrincipal!, 'hold_x')).rejects.toThrow(SUPERSEDED_READ);
    const newest = await d.start(3);
    await a.journal!.store()!.catchUp();
    expect(log.filter((line) => line.includes('stops taking new calls'))).toEqual([drainingLine(2, 1, 1)]);
    // The run in flight finishes first; only then does the copy exit.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(exits).toEqual([]);
    d.release();
    expect(textOf(await inFlight)).toBe('pong');
    await exitedOnce;
    expect(exits).toEqual([SUPERSEDED_EXIT_CODE]);
    // The newest generation serves on; generation 2, superseded in turn, drains too once it catches up.
    expect(textOf(await newest.gate.callTool(newest.stdioPrincipal, 'ping', {}, signal))).toBe('pong');
    // Its own reads may have got there first (it is then draining, or closed): otherwise catch it up now. Read
    // and started in one synchronous step, so it can't close in between.
    const bStore = b.journal!.store()!;
    if (bStore.supersededBy === null) await bStore.catchUp();
    expect(textOf(await b.gate.callTool(b.stdioPrincipal, 'ping', {}, signal))).toMatch(/^Refused\./);
  });
});
