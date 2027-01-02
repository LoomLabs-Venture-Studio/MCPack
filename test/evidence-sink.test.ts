/**
 * Evidence sinks, the reference file sink and the drain (plan 19-09 Task 1;
 * ADR-004 decision 7 `EvidenceSink`; D-19-24; 19-FORMAT-DRAFT §6.1, §6.3,
 * §8, §10): SK-1 … SK-4, the `config.evidence` refusals, the file sink's
 * files and local checkpoint store, and the drain's edges.
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync as writeFileRaw } from 'node:fs';
import * as fsp from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { createMCPackServer } from '../src/build.js';
import { EvidenceBuffer } from '../src/evidence/buffer.js';
import {
  createEvidenceDrain,
  DRAIN_BATCH_BYTES,
  evidenceMissingLine,
  KEPT_FILE_READ_AGAIN_LINE,
  keptFileUnreadLine,
  readPosition,
  SINK_POSITION_KEY,
} from '../src/evidence/drain.js';
import { KEPT_FILE, KEPT_FILE_UNKNOWN_LINE, KEPT_FILE_UNRECORDED_LINE, KeptFileUnreadableError, keptFileUnreadableMessage } from '../src/journal/compaction.js';
import type { DrainStore } from '../src/evidence/drain.js';
import { CHECKPOINTS_FILE, createFileEvidenceSink, DEFAULT_MAX_FILE_BYTES, evidenceFileName, EvidenceNumberError, fileEvidenceSink, fileSinkReopen, fileSinkStartupCheck } from '../src/evidence/file-sink.js';
import type { FileSinkIo } from '../src/evidence/file-sink.js';
import {
  DEFAULT_BUFFER_LIMIT_BYTES,
  DEFAULT_CHECKPOINT_INTERVAL_MS,
  DEFAULT_SINK_TIMEOUT_MS,
  EVIDENCE_NEEDS_JOURNAL,
  readEvidenceConfig,
} from '../src/evidence/sink.js';
import type { Checkpoint, EvidenceSink } from '../src/evidence/sink.js';
import { verifyEvidenceChain } from '../src/evidence/verify.js';
import { sameGenerationRefusal } from '../src/journal/file-store.js';
import { dutyKey } from '../src/journal/duties.js';
import { JournalFailedError, nodeRawFs } from '../src/journal/fileops.js';
import type { RawFs } from '../src/journal/fileops.js';
import { decodeHeader, HEADER_BYTES } from '../src/journal/format.js';
import type { JournalRecord } from '../src/journal/format.js';
import { runMcpackCli } from '../src/journal/tool.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { assemble, evidenceFingerprint, startAssembled } from '../src/serve.js';
import { HEALTHY_IO, assembleEnforcing } from './support/enforce.js';
import type { Assembled, EvidenceIo, JournalIo } from '../src/serve.js';
import type { DeploymentKeysConfig } from '../src/keys/provider.js';
import type { CommitBatch, CommitOptions, EvidenceRecord, HashSetting, Versioned } from '../src/state/store.js';
import type { EvidenceConfig, MCPackConfig } from '../src/types.js';
import * as publicApi from '../src/index.js';

/** 21A-12b: the sink refuses a file with group or other access, so a test's files are private, as the sink's own are. */
const writeFileSync = (path: Parameters<typeof writeFileRaw>[0], data: Parameters<typeof writeFileRaw>[1]): void => writeFileRaw(path, data, { mode: 0o600 });

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function tempDir(prefix = 'mcpack-sink-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

// ─── A served deployment over a journal ────────────────────────────────────────

const RULEBOOK = {
  version: 1,
  tools: { ping: { needsPlan: false } },
  planApproverRole: 'approver',
  planCaps: {},
} as Rulebook;

function tools(calls: { count: number }): BuildToolDefinition[] {
  return [
    {
      name: 'ping',
      description: 'Ping',
      inputSchema: { type: 'object', properties: { n: { type: 'integer', minimum: 0 } } },
      handler: () => {
        calls.count += 1;
        return 'pong';
      },
    },
  ] as BuildToolDefinition[];
}

function deploymentKeys(): DeploymentKeysConfig {
  const k = (id: string) => ({ active: { id, key: randomBytes(32) } });
  return { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k('p1') };
}

const SETTING: HashSetting = { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' };

interface Deployment {
  readonly root: string;
  readonly journalDir: string;
  readonly calls: { count: number };
  start(over?: { evidence?: EvidenceConfig; io?: EvidenceIo; journal?: JournalIo; durableWaitTimeoutMs?: number; generation?: number; watch?: boolean }): Promise<Assembled>;
}

async function deployment(): Promise<Deployment> {
  const root = await tempDir('mcpack-sink-served-');
  const calls = { count: 0 };
  const keys = deploymentKeys();
  const manifestOf = (generation: number): NonNullable<MCPackConfig['manifest']> => {
    const file = join(root, `manifest-${generation}.json`);
    writeFileSync(
      file,
      JSON.stringify({
        mcpackManifest: 1, deployment: { id: 'sink-test', generation }, evidence: { profile: 'facts' }, hooks: {}, rulebook: RULEBOOK,
        tools: tools(calls).map((tool) => manifestToolEntry(tool, 'local')),
      }),
    );
    return { file, hash: loadManifest(file).hash };
  };
  const d: Deployment = {
    root,
    journalDir: join(root, 'journal'),
    calls,
    async start(over = {}) {
      const config: MCPackConfig = {
        roles: { agent: { tools: '*' }, approver: { tools: '*' } },
        defaultRole: 'agent',
        keys,
        manifest: manifestOf(over.generation ?? 1),
        journal: { dir: d.journalDir, fsyncProbe: 'off', ...(over.durableWaitTimeoutMs === undefined ? {} : { durableWaitTimeoutMs: over.durableWaitTimeoutMs }) },
        ...(over.evidence === undefined ? {} : { evidence: over.evidence }),
      };
      const input = {
        ...createBuildBackend(tools(calls)),
        serverInfo: { name: 'sink-test', version: '1.0.0' },
        journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' as const, ...over.journal },
        evidenceIo: { drainDelayMs: 1, drainPollMs: 20, drainIntervalMs: 0, drainBackoffMs: { min: 5, max: 20 }, ...over.io },
      };
      // `watch`: no `config.enforce` (21A-12b's sink checks run in both modes), the healthy seam for the checks.
      const assembled = over.watch === true ? assemble(config, { ...input, enforceIo: HEALTHY_IO }) : assembleEnforcing(config, input);
      const started = await startAssembled(assembled);
      cleanups.push(async () => {
        started.handle.destroy();
        await started.journal?.close();
      });
      return started;
    },
  };
  return d;
}

const signal = (): AbortSignal => new AbortController().signal;

const ping = (started: Assembled, n = 0) => started.gate.callTool(started.stdioPrincipal, 'ping', { n }, signal());

/** Every evidence record in the journal, chained, in order. */
async function journalEvidence(started: Assembled): Promise<EvidenceRecord[]> {
  const records = await started.journal!.store()!.readAfter(0, { limit: 1_000_000 });
  return records.filter((r): r is Extract<JournalRecord, { kind: 'evidence' }> => r.kind === 'evidence').map((r) => r.record as unknown as EvidenceRecord);
}

const evidence = (started: Assembled) => started.handle.metrics().evidence!;

/** Wait until the drain has read the journal's evidence up to its end. */
async function measured(started: Assembled): Promise<number> {
  let head = 0;
  await vi.waitFor(async () => {
    const all = await journalEvidence(started);
    head = all[all.length - 1]!.evidenceSeq;
    expect(evidence(started).headEvidenceSeq).toBe(head);
  }, { timeout: 30_000, interval: 10 });
  return head;
}

/**
 * Wait until the journal holds `count` evidence records and the drain has read them all. A call's `completed`
 * record is committed after its answer with `durable: false` (src/pipeline/reserve.ts): it becomes readable at the
 * next durable batch or the writer's idle flush (IDLE_FLUSH_MS, 20 ms), after the call returned. A test that needs
 * a settled journal waits for it.
 */
async function measuredThrough(started: Assembled, count: number): Promise<void> {
  await vi.waitFor(async () => {
    expect((await journalEvidence(started)).length).toBe(count);
    expect(evidence(started).headEvidenceSeq).toBe(count);
  }, { timeout: 30_000, interval: 5 });
}

/** Wait until the sink has acknowledged everything in the journal. */
async function drained(started: Assembled): Promise<number> {
  let head = 0;
  // A call's completed record rides the next flush: on disk now, so it is the head (20-11a: the shutdown sends it).
  await started.journal!.store()!.flush();
  await vi.waitFor(async () => {
    const all = await journalEvidence(started);
    head = all[all.length - 1]!.evidenceSeq;
    expect(evidence(started).ackedThroughEvidenceSeq).toBe(head);
  }, { timeout: 30_000, interval: 10 });
  return head;
}

/** The file sink's records, in file and line order. */
function sinkRecords(dir: string): EvidenceRecord[] {
  return readdirSync(dir)
    .filter((name) => name.startsWith('evidence-'))
    .sort()
    .flatMap((name) => readFileSync(join(dir, name), 'utf8').split('\n').filter((line) => line !== ''))
    .map((line) => JSON.parse(line) as EvidenceRecord);
}

/** A sink that records what it gets and answers as told. */
function fakeSink(answer: (batch: readonly EvidenceRecord[], signal: AbortSignal) => Promise<{ ackedThroughSeq: number }> = async (b) => ({ ackedThroughSeq: b[b.length - 1]!.evidenceSeq })) {
  const seen: number[][] = [];
  const sink: EvidenceSink & { seen: number[][] } = {
    name: 'fake',
    destination: 'test:name-199',
    seen,
    write: async (batch: readonly EvidenceRecord[], s) => {
      seen.push(batch.map((r) => r.evidenceSeq));
      return answer(batch, s);
    },
    close: async () => undefined,
  };
  return sink;
}

// ─── SK-1 … SK-4 ───────────────────────────────────────────────────────────────

describe('SK-1: a replay after a crash between the sink write and the acknowledgement duplicates nothing', () => {
  it('SK-1 (file sink): the restarted drain sends again from the stored position; the file sink skips what it holds', async () => {
    const d = await deployment();
    const sinkDir = join(d.journalDir, 'evidence');
    // First run: the sink writes, but every acknowledgement "crashes" before it is recorded.
    const first = await d.start({ io: { beforeAck: async () => Promise.reject(new Error('crash before the acknowledgement')) } });
    for (let i = 0; i < 5; i += 1) await ping(first, i);
    await vi.waitFor(() => expect(sinkRecords(sinkDir).length).toBe(evidence(first).headEvidenceSeq), { timeout: 30_000, interval: 10 });
    expect(evidence(first).ackedThroughEvidenceSeq).toBe(0);
    first.handle.destroy();
    await first.journal!.close();

    // Restart: nothing recorded, so everything is sent again; the sink holds it already.
    const second = await d.start();
    const head = await drained(second);
    const held = sinkRecords(sinkDir).map((r) => r.evidenceSeq);
    expect(held).toEqual(Array.from({ length: head }, (_, i) => i + 1));
    expect(new Set(held).size).toBe(held.length);
  });

  it('SK-1 (fake sink): after a restart the sink is sent only evidenceSeqs past the recorded acknowledgement', async () => {
    const d = await deployment();
    const sink = fakeSink();
    const first = await d.start({ evidence: { sink } });
    await ping(first, 0);
    const acked = await drained(first);
    // From now on the sink takes the records, and the copy crashes before recording it.
    const crash = { on: true };
    const second = sink;
    first.handle.destroy();
    await first.journal!.close();
    const again = await d.start({ evidence: { sink: second }, io: { beforeAck: async () => (crash.on ? Promise.reject(new Error('crash')) : undefined) } });
    for (let i = 1; i < 4; i += 1) await ping(again, i);
    await vi.waitFor(() => expect(second.seen.flat()).toContain(evidence(again).headEvidenceSeq), { timeout: 30_000, interval: 10 });
    expect(evidence(again).ackedThroughEvidenceSeq).toBe(acked);
    again.handle.destroy();
    await again.journal!.close();

    const after = fakeSink();
    const third = await d.start({ evidence: { sink: after } });
    const head = await drained(third);
    const replayed = after.seen.flat();
    expect(Math.min(...replayed)).toBe(acked + 1);
    expect(replayed.every((seq) => seq > acked)).toBe(true);
    expect(Math.max(...replayed)).toBe(head);
  });
});

describe('SK-2: a sink that times out or throws is retried; acknowledgements never move back', () => {
  it('SK-2: throws, a timeout, a lower acknowledgement, one past the batch and a non-number are retried; the position only goes up', async () => {
    const d = await deployment();
    const answers: ((batch: readonly EvidenceRecord[], s: AbortSignal) => Promise<{ ackedThroughSeq: number }>)[] = [
      async () => Promise.reject(new Error('sink down')),
      // Never answers: the drain gives up after sinkTimeoutMs and aborts the signal.
      (_b, s) => new Promise((_, reject) => s.addEventListener('abort', () => reject(s.reason as Error))),
      async () => ({ ackedThroughSeq: 0 }),
      async () => ({ ackedThroughSeq: 'x' as unknown as number }),
      async (b) => ({ ackedThroughSeq: b[b.length - 1]!.evidenceSeq + 1_000 }),
    ];
    const sink = fakeSink((batch, s) => (answers.shift() ?? (async (b) => ({ ackedThroughSeq: b[b.length - 1]!.evidenceSeq })))(batch, s));
    const started = await d.start({ evidence: { sink, sinkTimeoutMs: 100 } });
    const positions: number[] = [];
    const watch = setInterval(() => positions.push(evidence(started).ackedThroughEvidenceSeq), 2);
    cleanups.push(() => clearInterval(watch));
    await ping(started, 0);
    const head = await drained(started);
    await ping(started, 1);
    const later = await drained(started);
    clearInterval(watch);
    // Four failures, then an acknowledgement past the batch counted as its last record.
    expect(evidence(started).sinkFailures).toBe(4);
    expect(evidence(started).sinkWrites).toBeGreaterThanOrEqual(2);
    expect(later).toBeGreaterThan(head);
    for (let i = 1; i < positions.length; i += 1) expect(positions[i]!).toBeGreaterThanOrEqual(positions[i - 1]!);
    expect(evidence(started).lastAckAt).not.toBeNull();
  });
});

describe('SK-3: with the sink down, decisions continue and the buffer grows by exactly the unacknowledged bytes', () => {
  it('SK-3: every call runs; bufferBytes equals the canonical JSON bytes of the evidence after the acknowledged position', async () => {
    const d = await deployment();
    const down = fakeSink(async () => Promise.reject(new Error('sink down')));
    const started = await d.start({ evidence: { sink: down } });
    await measured(started);
    const before = evidence(started).bufferBytes;
    for (let i = 0; i < 20; i += 1) expect((await ping(started, i)).isError).not.toBe(true);
    expect(d.calls.count).toBe(20);
    // Completions ride the next flush: compare once the meter has read the journal's end and nothing more lands.
    let head = 0;
    await vi.waitFor(async () => {
      head = await measured(started);
      const all = await journalEvidence(started);
      expect(all.filter((r) => r.phase === 'completed')).toHaveLength(20);
      expect(all[all.length - 1]!.evidenceSeq).toBe(head);
      const acked = evidence(started).ackedThroughEvidenceSeq;
      expect(acked).toBe(0);
      const unacked = all.filter((r) => r.evidenceSeq > acked).reduce((sum, r) => sum + Buffer.byteLength(JSON.stringify(r), 'utf8'), 0);
      expect(evidence(started).bufferBytes).toBe(unacked);
    }, { timeout: 30_000, interval: 10 });
    expect(evidence(started).bufferBytes).toBeGreaterThan(before);
    expect(evidence(started).headEvidenceSeq).toBe(head);
    expect(evidence(started).sinkFailures).toBeGreaterThan(0);
    expect(evidence(started).atLimit).toBe(false);
  });
});

describe('SK-4: the file sink rotates, fsyncs before it acknowledges, and its records verify', () => {
  it('SK-4: rotation at maxFileBytes; every record verifies with verifyEvidenceChain', async () => {
    const d = await deployment();
    const dir = join(d.root, 'sink');
    const started = await d.start({ evidence: { sink: fileEvidenceSink({ dir, maxFileBytes: 4_096 }) } });
    for (let i = 0; i < 12; i += 1) await ping(started, i);
    const head = await drained(started);
    const files = readdirSync(dir).filter((name) => name.startsWith('evidence-')).sort();
    expect(files.length).toBeGreaterThan(2);
    for (const name of files) {
      const size = statSync(join(dir, name)).size;
      const lines = readFileSync(join(dir, name), 'utf8').split('\n').filter((l) => l !== '');
      // Past maxFileBytes only when one line alone is.
      expect(size <= 4_096 || lines.length === 1).toBe(true);
      expect(name).toBe(evidenceFileName((JSON.parse(lines[0]!) as EvidenceRecord).evidenceSeq));
    }
    const records = sinkRecords(dir);
    expect(records.map((r) => r.evidenceSeq)).toEqual(Array.from({ length: head }, (_, i) => i + 1));
    const verified = verifyEvidenceChain(records, { setting: SETTING });
    expect(verified).toMatchObject({ ok: true, records: head });
    // The directory and files are private.
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('SK-4: each file is written and fsynced before write resolves', async () => {
    const dir = join(await tempDir(), 'sink');
    const log: string[] = [];
    const recording: FileSinkIo = {
      mkdir: (path, options) => fsp.mkdir(path, options),
      readdir: (path) => fsp.readdir(path),
      readFile: (path, encoding) => fsp.readFile(path, encoding),
      open: async (path, flags, mode) => wrapHandle(await fsp.open(path, flags, mode), path.endsWith('sink') ? 'dir' : path.slice(-10), log),
    };
    const sink = createFileEvidenceSink({ dir, maxFileBytes: 300 }, recording);
    const acked = await sink.write([fakeRecord(1, 200), fakeRecord(2, 200), fakeRecord(3, 10)], signal());
    log.push('acked');
    expect(acked.ackedThroughSeq).toBe(3);
    // File 1 written and synced before file 2 is opened; the new files' directory synced; then the acknowledgement.
    const first = log.indexOf(`sync ${evidenceFileName(1).slice(-10)}`);
    const second = log.indexOf(`sync ${evidenceFileName(2).slice(-10)}`);
    expect(log.indexOf(`write ${evidenceFileName(1).slice(-10)}`)).toBeLessThan(first);
    expect(first).toBeLessThan(log.indexOf(`open ${evidenceFileName(2).slice(-10)}`));
    expect(second).toBeLessThan(log.indexOf('sync dir'));
    expect(log.indexOf('sync dir')).toBeLessThan(log.indexOf('acked'));
    await sink.close();
  });
});

/** A record stand-in for the file sink alone (it reads only evidenceSeq, hash and evidencePrev). */
function fakeRecord(evidenceSeq: number, pad = 0): EvidenceRecord {
  return { evidenceSeq, seq: evidenceSeq * 2, pad: 'x'.repeat(pad), hash: `h${evidenceSeq}`, evidencePrev: `h${evidenceSeq - 1}` } as unknown as EvidenceRecord;
}

/** A FileHandle member, its methods bound to the handle. */
function bound(target: FileHandle, prop: string | symbol): unknown {
  const value = Reflect.get(target, prop) as unknown;
  return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
}

function wrapHandle(handle: FileHandle, label: string, log: string[]): FileHandle {
  log.push(`open ${label}`);
  return new Proxy(handle, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (prop === 'write' || prop === 'sync') {
        return async (...args: unknown[]) => {
          const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          log.push(`${String(prop)} ${label}`);
          return result;
        };
      }
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

// ─── The file sink ─────────────────────────────────────────────────────────────

describe('fileEvidenceSink (§6.3)', () => {
  it('skips records at or below what it holds, across a reopen', async () => {
    const dir = join(await tempDir(), 'sink');
    const sink = fileEvidenceSink({ dir });
    expect(await sink.write([fakeRecord(1), fakeRecord(2)], signal())).toEqual({ ackedThroughSeq: 2 });
    expect(await sink.write([fakeRecord(1), fakeRecord(2), fakeRecord(3)], signal())).toEqual({ ackedThroughSeq: 3 });
    expect(await sink.write([fakeRecord(2)], signal())).toEqual({ ackedThroughSeq: 3 });
    await sink.close();
    const reopened = fileEvidenceSink({ dir });
    expect(await reopened.write([fakeRecord(3), fakeRecord(4)], signal())).toEqual({ ackedThroughSeq: 4 });
    await reopened.close();
    expect(sinkRecords(dir).map((r) => r.evidenceSeq)).toEqual([1, 2, 3, 4]);
    expect(readdirSync(dir)).toEqual([evidenceFileName(1)]);
  });

  it('M1 (§9.4 rule 3): two instances open at once, writing in turn with overlaps, replays and a rotation, hold each record once', async () => {
    const dir = join(await tempDir(), 'sink');
    const line = Buffer.byteLength(`${JSON.stringify(fakeRecord(1))}\n`);
    // Two copies of a deployment each open their own instance; the drain moves between them, with no reopen.
    const x = fileEvidenceSink({ dir, maxFileBytes: 4 * line });
    const y = fileEvidenceSink({ dir, maxFileBytes: 4 * line });
    const range = (from: number, to: number): EvidenceRecord[] => Array.from({ length: to - from + 1 }, (_, i) => fakeRecord(from + i));
    const turns: [EvidenceSink, number, number, number][] = [
      [x, 1, 4, 4],
      [y, 1, 6, 6], // y's first write reads 4 held; 5 and 6 start the next file
      [x, 3, 8, 8], // x read 4 at its first write: 5 and 6 are y's, in a file x hasn't seen
      [y, 1, 8, 8], // a replay: y last wrote 6, x appended 7 and 8 to y's file
      [x, 9, 9, 9],
      [y, 8, 10, 10],
    ];
    for (const [sink, from, to, answer] of turns) expect([from, to, await sink.write(range(from, to), signal())]).toEqual([from, to, { ackedThroughSeq: answer }]);
    await x.close();
    await y.close();
    expect(sinkRecords(dir).map((r) => r.evidenceSeq)).toEqual(range(1, 10).map((r) => r.evidenceSeq));
    // Each file is named for its first record (§1), and the instances rotated in turn.
    const files = readdirSync(dir).filter((name) => name.startsWith('evidence-')).sort();
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const name of files) {
      const first = JSON.parse(readFileSync(join(dir, name), 'utf8').split('\n')[0]!) as EvidenceRecord;
      expect(name).toBe(evidenceFileName(first.evidenceSeq));
    }
  });

  it('I-5: its internal reopen reads the files again with the same options and I/O; only a reference file sink has one', async () => {
    const dir = join(await tempDir(), 'sink');
    const opened: string[] = [];
    const io: FileSinkIo = {
      mkdir: (path, options) => fsp.mkdir(path, options),
      readdir: (path) => fsp.readdir(path),
      open: (path, flags, mode) => (opened.push(`${flags} ${path.slice(dir.length + 1).replace(/copy-[0-9a-f]{12}/, 'copy')}`), fsp.open(path, flags, mode)),
    };
    const line = Buffer.byteLength(`${JSON.stringify(fakeRecord(1))}\n`);
    const sink = createFileEvidenceSink({ dir, maxFileBytes: 3 * line }, io);
    const reopen = fileSinkReopen(sink)!;
    expect(await sink.write([fakeRecord(1), fakeRecord(2)], signal())).toEqual({ ackedThroughSeq: 2 });
    // Another process's sink appends 3 meanwhile; this one still holds 2 in memory.
    const other = fileEvidenceSink({ dir });
    await other.write([fakeRecord(3)], signal());
    await other.close();
    await reopen();
    opened.length = 0;
    // Read again: 3 is held, and 2 (read once more, to compare); the file, which another process wrote to, is copied, and
    // both read there again (Phase 22); 4 starts the next file (maxFileBytes kept), through the same I/O.
    expect(await sink.write([fakeRecord(2), fakeRecord(3), fakeRecord(4)], signal())).toEqual({ ackedThroughSeq: 4 });
    expect(opened).toEqual([`r+ ${evidenceFileName(1)}`, `a ${evidenceFileName(1)}`, `r ${evidenceFileName(1)}`, `r ${evidenceFileName(1)}`, 'ax copy.tmp', 'r copy.tmp', 'r ', `ax ${evidenceFileName(4)}`, 'r ']);
    await reopen();
    await sink.close();
    expect(sinkRecords(dir).map((r) => r.evidenceSeq)).toEqual([1, 2, 3, 4]);
    // Configured, it is read as it is, so its reopen is found (carry 22). Nothing else is one: another sink, and
    // anything that isn't an object.
    expect(fileSinkReopen(readEvidenceConfig({ sink }, true)!.sink)).toBe(reopen);
    expect(fileSinkReopen(fakeSink())).toBeUndefined();
    expect(fileSinkReopen(undefined)).toBeUndefined();
    expect(fileSinkReopen(null)).toBeUndefined();
    expect(fileSinkReopen('file')).toBeUndefined();
    expect(Object.getOwnPropertySymbols(sink)).toEqual([]);
    expect(Object.keys(sink).sort()).toEqual(['checkpoints', 'close', 'destination', 'name', 'write']);
  });

  it('cuts a torn last line (an unacknowledged write) when it opens', async () => {
    const dir = join(await tempDir(), 'sink');
    const sink = fileEvidenceSink({ dir });
    await sink.write([fakeRecord(1), fakeRecord(2)], signal());
    await sink.close();
    const file = join(dir, evidenceFileName(1));
    writeFileSync(file, `${readFileSync(file, 'utf8')}{"evidenceSeq":3,"tor`);
    const reopened = fileEvidenceSink({ dir });
    expect(await reopened.write([fakeRecord(3)], signal())).toEqual({ ackedThroughSeq: 3 });
    await reopened.close();
    expect(sinkRecords(dir).map((r) => r.evidenceSeq)).toEqual([1, 2, 3]);
  });

  it('an empty newest file holds nothing; a file that is one torn line is emptied', async () => {
    const dir = join(await tempDir(), 'sink');
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, evidenceFileName(1)), '');
    const sink = fileEvidenceSink({ dir });
    expect(await sink.write([fakeRecord(1)], signal())).toEqual({ ackedThroughSeq: 1 });
    await sink.close();

    const other = join(await tempDir(), 'sink');
    mkdirSync(other, { mode: 0o700 });
    writeFileSync(join(other, evidenceFileName(5)), '{"evidenceSeq":5,"torn');
    const torn = fileEvidenceSink({ dir: other });
    // 4 is before what the file's name says it starts with, and nowhere in the sink: never acknowledged as held.
    await expect(torn.write([fakeRecord(4), fakeRecord(5)], signal())).rejects.toThrow("can't tell whether it held the journal's record with evidenceSeq 4");
    expect(await torn.write([fakeRecord(5)], signal())).toEqual({ ackedThroughSeq: 5 });
    await torn.close();
    expect(sinkRecords(other).map((r) => r.evidenceSeq)).toEqual([5]);
  });

  it('#8 (b): after the first file is cut to nothing, a batch that starts later goes to a file named for its first record', async () => {
    const dir = join(await tempDir(), 'sink');
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, evidenceFileName(1)), '{"torn":');
    const sink = fileEvidenceSink({ dir });
    expect(await sink.write([fakeRecord(5), fakeRecord(6)], signal())).toEqual({ ackedThroughSeq: 6 });
    await sink.close();
    expect(readFileSync(join(dir, evidenceFileName(1)), 'utf8')).toBe('');
    expect(readFileSync(join(dir, evidenceFileName(5)), 'utf8').split('\n').filter((l) => l !== '').map((l) => (JSON.parse(l) as EvidenceRecord).evidenceSeq)).toEqual([5, 6]);
    // A first record still goes to the emptied first file.
    const again = join(await tempDir(), 'sink');
    mkdirSync(again, { mode: 0o700 });
    writeFileSync(join(again, evidenceFileName(1)), '{"torn":');
    const first = fileEvidenceSink({ dir: again });
    expect(await first.write([fakeRecord(1)], signal())).toEqual({ ackedThroughSeq: 1 });
    await first.close();
    expect(readdirSync(again)).toEqual([evidenceFileName(1)]);
    expect(sinkRecords(again).map((r) => r.evidenceSeq)).toEqual([1]);
  });

  it('a batch that does not continue what it holds starts a new file', async () => {
    const dir = join(await tempDir(), 'sink');
    const sink = fileEvidenceSink({ dir });
    await sink.write([fakeRecord(1)], signal());
    expect(await sink.write([fakeRecord(5), fakeRecord(6)], signal())).toEqual({ ackedThroughSeq: 6 });
    await sink.close();
    expect(readdirSync(dir).sort()).toEqual([evidenceFileName(1), evidenceFileName(5)]);
  });

  it('refuses damaged newest files instead of guessing', async () => {
    const long = join(await tempDir(), 'sink');
    mkdirSync(long, { mode: 0o700 });
    writeFileSync(join(long, evidenceFileName(1)), `${'y'.repeat(70_000)}\n`);
    await expect(fileEvidenceSink({ dir: long }).write([fakeRecord(1)], signal())).rejects.toThrow('has a line over 65536 bytes');

    const noSeq = join(await tempDir(), 'sink');
    mkdirSync(noSeq, { mode: 0o700 });
    writeFileSync(join(noSeq, evidenceFileName(1)), '{"seq":1}\n');
    await expect(fileEvidenceSink({ dir: noSeq }).write([fakeRecord(1)], signal())).rejects.toThrow('has no evidenceSeq');
  });

  it('#8 (a): a torn tail the length of the window is cut off a valid line; an empty last line and a last line that is not JSON are refused with MCPack: texts', async () => {
    // The 64 KiB tail starts at the line end after the first record, then 65,535 torn bytes: the last whole line is
    // entirely before the tail. Cutting the torn bytes leaves a valid file (20-RV-8, the second reviewer #7: it used to be refused
    // as "a line over 65536 bytes", judged in the window read before the cut), and the sink reads the line again.
    const before = join(await tempDir(), 'sink');
    mkdirSync(before, { mode: 0o700 });
    writeFileSync(join(before, evidenceFileName(1)), `${JSON.stringify(fakeRecord(1))}\n${'x'.repeat(65_535)}`);
    expect(await fileEvidenceSink({ dir: before }).write([fakeRecord(2)], signal())).toEqual({ ackedThroughSeq: 2 });
    expect(sinkRecords(before).map((r) => r.evidenceSeq)).toEqual([1, 2]);
    const empty = join(await tempDir(), 'sink');
    mkdirSync(empty, { mode: 0o700 });
    writeFileSync(join(empty, evidenceFileName(1)), '\n{"evidenceSeq":1,"tor');
    await expect(fileEvidenceSink({ dir: empty }).write([fakeRecord(1)], signal())).rejects.toThrow(
      `MCPack: the last line of the evidence file ${evidenceFileName(1)} isn't JSON.`,
    );
    const garbled = join(await tempDir(), 'sink');
    mkdirSync(garbled, { mode: 0o700 });
    writeFileSync(join(garbled, evidenceFileName(1)), `${JSON.stringify(fakeRecord(1))}\n{"evidenceSeq":2,\n`);
    await expect(fileEvidenceSink({ dir: garbled }).write([fakeRecord(3)], signal())).rejects.toThrow(
      `MCPack: the last line of the evidence file ${evidenceFileName(1)} isn't JSON.`,
    );
    const zero = join(await tempDir(), 'sink');
    mkdirSync(zero, { mode: 0o700 });
    writeFileSync(join(zero, evidenceFileName(1)), '{"evidenceSeq":0}\n');
    await expect(fileEvidenceSink({ dir: zero }).write([fakeRecord(1)], signal())).rejects.toThrow('has no evidenceSeq');
  });

  it('a failed write is retried from a fresh open; an aborted signal refuses at once', async () => {
    const dir = join(await tempDir(), 'sink');
    let fail = true;
    const io: FileSinkIo = {
      mkdir: (path, options) => fsp.mkdir(path, options),
      readdir: (path) => fsp.readdir(path),
      readFile: (path, encoding) => fsp.readFile(path, encoding),
      open: async (path, flags, mode) => {
        const handle = await fsp.open(path, flags, mode);
        if (!path.endsWith('.jsonl') || !fail) return handle;
        fail = false;
        return new Proxy(handle, {
          get: (target, prop) => (prop === 'sync' ? async () => Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' })) : bound(target, prop)),
        });
      },
    };
    const sink = createFileEvidenceSink({ dir }, io);
    await expect(sink.write([fakeRecord(1)], signal())).rejects.toThrow('EIO');
    expect(await sink.write([fakeRecord(1), fakeRecord(2)], signal())).toEqual({ ackedThroughSeq: 2 });
    const aborted = new AbortController();
    aborted.abort(new Error('stopped'));
    await expect(sink.write([fakeRecord(3)], aborted.signal)).rejects.toThrow('stopped');
    await sink.close();
    expect(sinkRecords(dir).map((r) => r.evidenceSeq)).toEqual([1, 2]);
  });

  it('a directory that cannot be fsynced (EINVAL) is skipped; other errors are not', async () => {
    const make = (code: string): FileSinkIo => ({
      mkdir: (path, options) => fsp.mkdir(path, options),
      readdir: (path) => fsp.readdir(path),
      readFile: (path, encoding) => fsp.readFile(path, encoding),
      open: async (path, flags, mode) => {
        const handle = await fsp.open(path, flags, mode);
        if (path.endsWith('.jsonl')) return handle;
        return new Proxy(handle, {
          get: (target, prop) => (prop === 'sync' ? async () => Promise.reject(Object.assign(new Error(code), { code })) : bound(target, prop)),
        });
      },
    });
    const ok = createFileEvidenceSink({ dir: join(await tempDir(), 'a') }, make('EINVAL'));
    expect(await ok.write([fakeRecord(1)], signal())).toEqual({ ackedThroughSeq: 1 });
    await ok.close();
    const bad = createFileEvidenceSink({ dir: join(await tempDir(), 'b') }, make('EIO'));
    await expect(bad.write([fakeRecord(1)], signal())).rejects.toThrow('EIO');
    await bad.close();
  });

  it('closing survives a handle that fails to close', async () => {
    const dir = join(await tempDir(), 'sink');
    const io: FileSinkIo = {
      mkdir: (path, options) => fsp.mkdir(path, options),
      readdir: (path) => fsp.readdir(path),
      readFile: (path, encoding) => fsp.readFile(path, encoding),
      open: async (path, flags, mode) => {
        const handle = await fsp.open(path, flags, mode);
        if (!path.endsWith('.jsonl')) return handle;
        return new Proxy(handle, {
          get: (target, prop) => (prop === 'close' ? async () => (await target.close(), Promise.reject(new Error('close failed'))) : bound(target, prop)),
        });
      },
    };
    const sink = createFileEvidenceSink({ dir }, io);
    await sink.write([fakeRecord(1)], signal());
    await expect(sink.close()).resolves.toBeUndefined();
  });

  it('validates its options', () => {
    expect(() => fileEvidenceSink(undefined as never)).toThrow('MCPack: fileEvidenceSink needs options { dir, maxFileBytes? }, but they are undefined.');
    expect(() => fileEvidenceSink({ dir: 'relative' })).toThrow(`MCPack: fileEvidenceSink's dir must be an absolute path, but it is "relative".`);
    expect(() => fileEvidenceSink({ dir: 7 as never })).toThrow("MCPack: fileEvidenceSink's dir must be an absolute path, but it is number 7.");
    expect(() => fileEvidenceSink({ dir: '/tmp/x', maxFileBytes: 0 })).toThrow("MCPack: fileEvidenceSink's maxFileBytes must be a positive whole number of bytes, but it is number 0.");
    expect(DEFAULT_MAX_FILE_BYTES).toBe(64 * 1024 * 1024);
    expect(fileEvidenceSink({ dir: '/tmp/x' }).name).toBe('file');
  });

  it('keeps a local checkpoint store in checkpoints.jsonl, compare-and-append', async () => {
    const dir = join(await tempDir(), 'sink');
    const store = fileEvidenceSink({ dir }).checkpoints!;
    expect(store.location).toBe('local');
    expect(await store.latest(signal())).toBeNull();
    const head = `sha384:${'a'.repeat(96)}` as const;
    const first: Checkpoint = { v: 0, deployment: 'd', seq: 10, head, evidenceSeq: 4, evidenceHead: head, policyHash: head, setting: SETTING, ts: 1, prev: null };
    expect(await store.append({ ...first, prev: head }, signal())).toEqual({ ok: false, reason: 'conflict' });
    expect(await store.append(first, signal())).toEqual({ ok: true });
    expect(await store.append(first, signal())).toEqual({ ok: true });
    expect(await store.latest(signal())).toEqual(first);
    const { canonicalise } = await import('../src/canonical.js');
    const { createHash } = await import('node:crypto');
    const prev = `sha384:${createHash('sha384').update(canonicalise(first, { undefinedMembers: 'omit' })).digest('hex')}` as const;
    const second: Checkpoint = { ...first, seq: 20, evidenceSeq: 9, prev };
    expect(await store.append({ ...second, seq: 10 }, signal())).toEqual({ ok: false, reason: 'conflict' });
    expect(await store.append({ ...second, evidenceSeq: 3 }, signal())).toEqual({ ok: false, reason: 'conflict' });
    expect(await store.append({ ...second, prev: null }, signal())).toEqual({ ok: false, reason: 'conflict' });
    expect(await store.append(second, signal())).toEqual({ ok: true });
    expect(await store.latest(signal())).toEqual(second);
    expect(readFileSync(join(dir, CHECKPOINTS_FILE), 'utf8').split('\n').filter((l) => l !== '')).toHaveLength(2);
    writeFileSync(join(dir, CHECKPOINTS_FILE), '\n');
    expect(await store.latest(signal())).toBeNull();
  });

  it('an unreadable checkpoint file is an error, not an empty store', async () => {
    const dir = join(await tempDir(), 'sink');
    mkdirSync(join(dir, CHECKPOINTS_FILE), { recursive: true });
    await expect(fileEvidenceSink({ dir }).checkpoints!.latest(signal())).rejects.toThrow();
  });
});

// ─── The drain over a stand-in store ───────────────────────────────────────────

/** A journal stand-in: records in seq order, and a state map with versions. */
function standInStore(count: number, pad = 0) {
  const records: JournalRecord[] = [];
  let seq = 0;
  const addEvidence = (n: number): void => {
    for (let i = 0; i < n; i += 1) {
      seq += 1;
      records.push({ kind: 'state', seq, key: `k${seq}`, value: 1 } as unknown as JournalRecord);
      seq += 1;
      const evidenceSeq = records.filter((r) => r.kind === 'evidence').length + 1;
      records.push({ v: 0, kind: 'evidence', record: { evidenceSeq, seq, pad: 'p'.repeat(pad), hash: `h${evidenceSeq}`, evidencePrev: `h${evidenceSeq - 1}` } } as unknown as JournalRecord);
    }
  };
  addEvidence(count);
  const state = new Map<string, Versioned<unknown>>();
  let version = 0;
  const store: DrainStore & { addEvidence(n: number): void; state: typeof state; failCommit?: () => unknown; failRead?: () => unknown } = {
    state,
    addEvidence,
    get headSeq() {
      return seq;
    },
    async readAfter(after, opts = {}) {
      if (store.failRead !== undefined) throw store.failRead();
      return records.filter((r) => (r.kind === 'evidence' ? r.record.seq : (r as { seq: number }).seq) > after).slice(0, opts.limit ?? 1024);
    },
    async get<T>(key: string) {
      return state.get(key) as Versioned<T> | undefined;
    },
    async commit(batch: CommitBatch) {
      if (store.failCommit !== undefined) throw store.failCommit();
      for (const [key, expected] of Object.entries(batch.expect ?? {})) {
        if ((state.get(key)?.version ?? 0) !== expected) return { ok: false as const, conflict: `version:${key}` };
      }
      for (const [key, value] of Object.entries(batch.put)) state.set(key, { version: (version += 1), value });
      return { ok: true as const };
    },
  };
  return store;
}

function drainOf(store: ReturnType<typeof standInStore>, sink: EvidenceSink, over: Partial<Parameters<typeof createEvidenceDrain>[0]> = {}) {
  const buffer = new EvidenceBuffer({ limitBytes: 1 << 30, log: () => undefined });
  const drain = createEvidenceDrain({ store, sink, buffer, sinkTimeoutMs: 1_000, gateNow: () => 1, delayMs: 1, pollMs: 10, sendIntervalMs: 0, backoffMs: { min: 2, max: 8 }, ...over });
  // Bounded (20-RV-4: a stop without a deadline waits for a write in flight), whatever a test left writing.
  cleanups.push(() => drain.stop({ deadline: performance.now() + 1_000 }));
  return { buffer, drain };
}

async function startBuffer(buffer: EvidenceBuffer, store: ReturnType<typeof standInStore>): Promise<void> {
  await buffer.start({ freeBytes: async () => 1 << 30, ackedEvidenceSeq: readPosition(store.state.get(SINK_POSITION_KEY)).evidenceSeq });
}

describe('the drain', () => {
  it('sends at most 1 MiB per write, in order, and reads past the window again from the journal', async () => {
    const store = standInStore(150, 20_000);
    const sink = fakeSink();
    const sizes: number[] = [];
    const measuring = fakeSink(async (batch) => {
      sizes.push(batch.reduce((sum, r) => sum + Buffer.byteLength(JSON.stringify(r)), 0));
      return { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq };
    });
    const { buffer, drain } = drainOf(store, measuring);
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(150), { timeout: 30_000, interval: 5 });
    expect(Math.max(...sizes)).toBeLessThanOrEqual(DRAIN_BATCH_BYTES);
    expect(measuring.seen.flat()).toEqual(Array.from({ length: 150 }, (_, i) => i + 1));
    expect(buffer.bytes).toBe(0);
    expect(readPosition(store.state.get(SINK_POSITION_KEY))).toEqual({ evidenceSeq: 150, seq: 300 });
    void sink;
  });

  it('a partial acknowledgement sends the rest again; notify wakes it for new records', async () => {
    const store = standInStore(4);
    const sink = fakeSink(async (batch) => ({ ackedThroughSeq: batch[0]!.evidenceSeq }));
    const { buffer, drain } = drainOf(store, sink);
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(4), { timeout: 30_000, interval: 5 });
    expect(sink.seen[0]).toEqual([1, 2, 3, 4]);
    expect(sink.seen[1]).toEqual([2, 3, 4]);
    store.addEvidence(2);
    drain.notify();
    drain.notify();
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(6), { timeout: 30_000, interval: 5 });
    expect(drain.status()).toMatchObject({ sinkFailures: 0, position: { evidenceSeq: 6, seq: 12 } });
  });

  it('a position another writer moved further is adopted; a refused or failing record is retried', async () => {
    const store = standInStore(3);
    store.state.set(SINK_POSITION_KEY, { version: 0, value: { v: 0, evidenceSeq: 'bad', seq: 0 } });
    const sink = fakeSink();
    let refuse = 2;
    const commit = store.commit.bind(store);
    store.commit = async (batch, opts) => {
      if (refuse > 0) {
        refuse -= 1;
        // Someone recorded a position further on meanwhile, the first time; a plain conflict the second.
        if (refuse === 1) store.state.set(SINK_POSITION_KEY, { version: 99, value: { v: 0, evidenceSeq: 3, seq: 6 } });
        return { ok: false as const, conflict: 'version:x' };
      }
      return commit(batch, opts);
    };
    const { buffer, drain } = drainOf(store, sink);
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(3), { timeout: 30_000, interval: 5 });

    // The journal failing under the acknowledgement marks D9's failed state.
    const failing = standInStore(2);
    failing.failCommit = () => new JournalFailedError({ op: 'fsync', code: 'EIO' } as never);
    const second = drainOf(failing, fakeSink());
    await startBuffer(second.buffer, failing);
    await second.drain.start();
    await vi.waitFor(() => expect(second.buffer.cause()).toBe('failed'), { timeout: 30_000, interval: 5 });
  });

  it("I-10: a position recorded past this copy's is adopted only while its fence is current (a fresh read); a stale holder anchors nothing", async () => {
    const store = standInStore(3);
    const dutyRecord = dutyKey('drain');
    store.state.set(dutyRecord, { version: 5, value: { v: 0, epoch: 1 } });
    const freshReads: string[] = [];
    const get = store.get.bind(store);
    store.get = async <T,>(key: string, opts?: { readonly fresh?: boolean }) => {
      if (opts?.fresh === true) freshReads.push(key);
      return get<T>(key);
    };
    const duty = { held: true, lockHeld: true, fence: (): Readonly<Record<string, number>> | null => ({ [dutyRecord]: 5 }) };
    // While this copy's write is out, another copy takes the duty over (epoch 2) and records a position past it.
    let meanwhile = (): void => {
      store.state.set(dutyRecord, { version: 6, value: { v: 0, epoch: 2 } });
      store.state.set(SINK_POSITION_KEY, { version: 90, value: { v: 0, evidenceSeq: 3, seq: 6 } });
    };
    const sink = fakeSink(async (batch) => {
      meanwhile();
      return { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq };
    });
    const acked: number[] = [];
    const checkpoints = {
      acked: (record: EvidenceRecord) => void acked.push(record.evidenceSeq),
      close: async () => undefined,
      metrics: () => ({ checkpoints: 0, checkpointFailures: 0, lastCheckpointSeq: null }),
    };
    const { buffer, drain } = drainOf(store, sink, { duty, checkpoints });
    await startBuffer(buffer, store);
    await drain.start();
    // The stale holder's acknowledgement isn't recorded or adopted, and nothing is anchored: it tries again later.
    await vi.waitFor(() => expect(sink.seen.length > 2 || acked.length > 0).toBe(true), { timeout: 30_000, interval: 5 });
    expect(acked).toEqual([]);
    expect(freshReads).toContain(dutyRecord);
    expect(drain.status().position.evidenceSeq).toBe(0);
    expect(buffer.ackedEvidenceSeq).toBe(0);
    // Its fence current again (the record names its version): the late landing is adopted and anchored.
    duty.fence = () => ({ [dutyRecord]: 6 });
    await vi.waitFor(() => expect(acked).toEqual([3]), { timeout: 30_000, interval: 5 });
    expect(drain.status().position).toEqual({ evidenceSeq: 3, seq: 6 });
    expect(buffer.ackedEvidenceSeq).toBe(3);
    // A fence that is gone (the duty lost) adopts nothing either, whatever position is stored.
    duty.fence = () => null;
    meanwhile = () => store.state.set(SINK_POSITION_KEY, { version: 91, value: { v: 0, evidenceSeq: 4, seq: 8 } });
    const reads = freshReads.length;
    store.addEvidence(1);
    drain.notify();
    await vi.waitFor(() => expect(sink.seen.filter((seen) => seen[0] === 4).length).toBeGreaterThan(2), { timeout: 30_000, interval: 5 });
    expect(acked).toEqual([3]);
    expect(drain.status().position.evidenceSeq).toBe(3);
    expect(freshReads).toHaveLength(reads);
  });

  it('a read that fails is retried; a journal that failed marks D9 failed', async () => {
    const store = standInStore(2);
    const sink = fakeSink();
    const { buffer, drain } = drainOf(store, sink);
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(2), { timeout: 30_000, interval: 5 });
    // The read fails once; the drain then reads again.
    let readFailed!: () => void;
    const failedOnce = new Promise<void>((resolve) => (readFailed = resolve));
    store.failRead = () => {
      readFailed();
      return new Error('read failed');
    };
    store.addEvidence(1);
    drain.notify();
    await failedOnce;
    store.failRead = undefined;
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(3), { timeout: 30_000, interval: 5 });
    store.failRead = () => new JournalFailedError({ op: 'read', code: 'EIO' } as never);
    store.addEvidence(1);
    drain.notify();
    await vi.waitFor(() => expect(buffer.cause()).toBe('failed'), { timeout: 30_000, interval: 5 });
  });

  it('stop aborts a write in flight and waits for it; nothing runs after', async () => {
    const store = standInStore(1);
    let aborted: unknown;
    const sink = fakeSink((_b, s) => new Promise((_, reject) => s.addEventListener('abort', () => {
      aborted = s.reason;
      reject(s.reason as Error);
    })));
    const { buffer, drain } = drainOf(store, sink, { sinkTimeoutMs: 60_000 });
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(sink.seen.length).toBe(1), { timeout: 30_000, interval: 5 });
    await drain.stop();
    expect(String(aborted)).toContain('the evidence drain stopped');
    drain.notify();
    await drain.stop();
    expect(buffer.ackedEvidenceSeq).toBe(0);
  });

  it('paces sink writes: at most one per interval, unless half a batch or more is waiting', async () => {
    const store = standInStore(1);
    const at: number[] = [];
    const sink = fakeSink(async (batch) => (at.push(performance.now()), { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq }));
    const { buffer, drain } = drainOf(store, sink, { sendIntervalMs: 300 });
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(1), { timeout: 30_000, interval: 5 });
    store.addEvidence(1);
    drain.notify();
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(2), { timeout: 30_000, interval: 5 });
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(250);
    // Half a batch waiting goes at once.
    const big = standInStore(30, 20_000);
    const bigSink = fakeSink(async (batch) => (at.push(performance.now()), { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq }));
    const second = drainOf(big, bigSink, { sendIntervalMs: 60_000 });
    await startBuffer(second.buffer, big);
    await second.drain.start();
    await vi.waitFor(() => expect(second.buffer.ackedEvidenceSeq).toBe(30), { timeout: 30_000, interval: 5 });
    big.addEvidence(30);
    second.drain.notify();
    await vi.waitFor(() => expect(second.buffer.ackedEvidenceSeq).toBe(60), { timeout: 30_000, interval: 5 });
    await drain.stop();
  });

  it('reads in pages, yielding between them; a stale stored seq reads again only what is past the position', async () => {
    const store = standInStore(600);
    // The position says evidence 2, but resumes reading at seq 0: evidence 1 and 2 are skipped, never sent.
    store.state.set(SINK_POSITION_KEY, { version: 1, value: { v: 0, evidenceSeq: 2, seq: 0 } });
    const sink = fakeSink();
    const { buffer, drain } = drainOf(store, sink);
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(600), { timeout: 30_000, interval: 5 });
    expect(Math.min(...sink.seen.flat())).toBe(3);
  });

  it('refilling stops at records the drain has not measured yet; a stale seq is skipped there too', async () => {
    const store = standInStore(80, 20_000);
    store.state.set(SINK_POSITION_KEY, { version: 1, value: { v: 0, evidenceSeq: 1, seq: 0 } });
    let first = true;
    const sink = fakeSink(async (batch) => {
      // Records land while the first batch is out: the refill after it meets them before they are measured.
      if (first) {
        first = false;
        store.addEvidence(5);
      }
      return { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq };
    });
    const { buffer, drain } = drainOf(store, sink);
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(85), { timeout: 30_000, interval: 5 });
    expect(sink.seen.flat()).toEqual(Array.from({ length: 84 }, (_, i) => i + 2));
  });

  it('records at or below the position, if a store gives them again, are skipped when refilling', async () => {
    const store = standInStore(80, 20_000);
    const readAfter = store.readAfter.bind(store);
    const firstEvidence = (await readAfter(0, { limit: 2 }))[1]!;
    store.readAfter = async (after, opts) => [firstEvidence, ...(await readAfter(after, opts))];
    const sink = fakeSink();
    const { buffer, drain } = drainOf(store, sink);
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(80), { timeout: 30_000, interval: 5 });
    expect(sink.seen.flat()).toEqual(Array.from({ length: 80 }, (_, i) => i + 1));
  });

  it('carry 22 (b): a reopen that fails once is tried again before the next send, so the file sink reads its files again and the drain delivers every record once', async () => {
    const dir = join(await tempDir(), 'sink');
    const sink = fileEvidenceSink({ dir });
    const reopen = fileSinkReopen(sink)!;
    // This copy's sink wrote 1 and 2 (it holds 2 in memory); another copy's then appended 3 to the same files.
    expect(await sink.write([fakeRecord(1), fakeRecord(2)], signal())).toEqual({ ackedThroughSeq: 2 });
    const other = fileEvidenceSink({ dir });
    await other.write([fakeRecord(3)], signal());
    await other.close();
    // This copy's drain starts sending from the stored position, 2. Its first reopen fails.
    const store = standInStore(4);
    store.state.set(SINK_POSITION_KEY, { version: 1, value: { v: 0, evidenceSeq: 2, seq: 4 } });
    let reopens = 0;
    const { buffer, drain } = drainOf(store, sink, {
      beforeSending: async () => {
        reopens += 1;
        if (reopens === 1) throw new Error('reopen failed');
        await reopen();
      },
    });
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(4), { timeout: 30_000, interval: 5 });
    // Tried again, and the files were read again: 3 is skipped, 4 appended. Every record once.
    expect(reopens).toBe(2);
    expect(sinkRecords(dir).map((r) => r.evidenceSeq)).toEqual([1, 2, 3, 4]);
    await sink.close();
  });

  it('stopping during the acknowledgement records nothing', async () => {
    const store = standInStore(1);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let atAck!: () => void;
    const acking = new Promise<void>((resolve) => (atAck = resolve));
    const { buffer, drain } = drainOf(store, fakeSink(), {
      beforeAck: () => {
        atAck();
        return gate;
      },
    });
    await startBuffer(buffer, store);
    await drain.start();
    // The sink answered and the drain is about to record its acknowledgement: stop now.
    await acking;
    const stopping = drain.stop();
    release();
    await stopping;
    expect(store.state.get(SINK_POSITION_KEY)).toBeUndefined();
  });
});

// ─── The final drain and the stop (20-11a; draft §5.1 steps 4 to 6) ─────────────

/** Commits through the stand-in store, with the options each was given. */
function recordingCommits(store: ReturnType<typeof standInStore>): { readonly opts: (CommitOptions | undefined)[] } {
  const seen = { opts: [] as (CommitOptions | undefined)[] };
  const commit = store.commit.bind(store);
  store.commit = async (batch, opts) => {
    seen.opts.push(opts);
    return commit(batch, opts);
  };
  return seen;
}

/** A checkpointer stand-in: what the drain hands it, in order. */
function checkpointCalls() {
  const calls: string[] = [];
  return {
    calls,
    checkpoints: {
      acked: (record: EvidenceRecord) => void calls.push(`acked ${record.evidenceSeq}`),
      close: async (options?: { readonly deadline?: number }) => void calls.push(options?.deadline === undefined ? 'close' : 'close by deadline'),
      metrics: () => ({ checkpoints: 0, checkpointFailures: 0, lastCheckpointSeq: null }),
    },
  };
}

describe('evidence numbers used again: the drain (Phase 22)', () => {
  it('the file sink\'s refusal goes to the operator log at once, and once, however often the growing batch is sent; again when its text changes, or after an acknowledgement', async () => {
    const lines: string[] = [];
    const buffer = new EvidenceBuffer({ limitBytes: 1 << 30, log: (line) => lines.push(line) });
    const store = standInStore(3);
    const state = { refuse: true, writes: 0, why: 'a file is away' };
    const sink = fakeSink(async (batch) => {
      state.writes += 1;
      const last = batch[batch.length - 1]!.evidenceSeq;
      if (state.refuse) throw new EvidenceNumberError(`refused: ${state.why}`);
      return { ackedThroughSeq: last };
    });
    const { drain } = drainOf(store, sink, { buffer });
    await startBuffer(buffer, store);
    await drain.start();
    const refusedMore = async (): Promise<void> => {
      const from = state.writes;
      store.addEvidence(1);
      await vi.waitFor(() => expect(state.writes).toBeGreaterThan(from + 2), { timeout: 30_000, interval: 2 });
    };
    await refusedMore();
    await refusedMore();
    expect(lines).toEqual(['refused: a file is away']);
    // The operator put the file back, and the refusal has another cause now: they are told that one too.
    state.why = 'another record';
    await refusedMore();
    await refusedMore();
    expect(lines).toEqual(['refused: a file is away', 'refused: another record']);
    expect(drain.status().sinkFailures).toBeGreaterThanOrEqual(4);
    expect(buffer.ackedEvidenceSeq).toBe(0);
    state.refuse = false;
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(7), { timeout: 30_000, interval: 2 });
    state.refuse = true;
    await refusedMore();
    expect(lines).toEqual(['refused: a file is away', 'refused: another record', 'refused: another record']);
  });

  it('any other failure of a sink stays out of the log: its text is the adapter\'s own', async () => {
    const lines: string[] = [];
    const buffer = new EvidenceBuffer({ limitBytes: 1 << 30, log: (line) => lines.push(line) });
    const store = standInStore(3);
    const { drain } = drainOf(store, fakeSink(async () => Promise.reject(new Error('sink down: https://user:secret@sink'))), { buffer });
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(drain.status().sinkFailures).toBeGreaterThan(2), { timeout: 30_000, interval: 2 });
    expect(lines).toEqual([]);
  });
});

describe('evidence that is gone: the drain (Phase 22)', () => {
  /** A stand-in journal of 8 evidence records whose 3 to 5 no file holds while `gone`, and a drain over it with its lines. */
  function holed(sink: EvidenceSink & { readonly seen: number[][] } = fakeSink()) {
    const whole = standInStore(8);
    const hole = { gone: true };
    const store: typeof whole = Object.assign(whole, {
      readAfter: ((read) => async (seq: number, opts?: { readonly limit?: number }) =>
        (await read(seq, opts)).filter((r) => !(hole.gone && r.kind === 'evidence' && r.record.evidenceSeq >= 3 && r.record.evidenceSeq <= 5)))(whole.readAfter),
    });
    const lines: string[] = [];
    const buffer = new EvidenceBuffer({ limitBytes: 1 << 30, log: (line) => lines.push(line) });
    return { store, hole, sink, lines, buffer, drain: drainOf(store, sink, { buffer }).drain };
  }
  const acked = (evidenceSeq: number): Versioned<unknown> => ({ version: 1, value: { v: 0, evidenceSeq, seq: evidenceSeq * 2 } });

  it('it sends what is before it, names it once, and records the skip before anything after it is sent', async () => {
    const stored: unknown[] = [];
    const sink = fakeSink(async (batch) => {
      stored.push(store.state.get(SINK_POSITION_KEY)?.value);
      return { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq };
    });
    const { store, lines, buffer, drain } = holed(sink);
    const durable: unknown[] = [];
    const commit = store.commit;
    store.commit = async (batch, opts) => (durable.push(opts?.durable), commit(batch, opts));
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(8), { timeout: 30_000, interval: 2 });
    expect(sink.seen).toEqual([[1, 2], [6, 7, 8]]);
    const skipped = { evidenceSeq: 5, seq: 11 };
    expect(stored).toEqual([undefined, { v: 0, evidenceSeq: 2, seq: 4, skipped }]);
    // The skip's commit alone waits for the disk.
    expect(durable).toEqual([false, undefined, false]);
    expect(store.state.get(SINK_POSITION_KEY)?.value).toEqual({ v: 0, evidenceSeq: 8, seq: 16, skipped });
    expect(lines).toEqual([evidenceMissingLine(3, 5)]);
    expect(buffer.bytes).toBe(0);
  });

  it('a record read after the gap takes its room in the buffer until the sink has it', async () => {
    let accepts = true;
    const sink = fakeSink(async (batch) => {
      if (!accepts) throw new Error('down');
      accepts = false;
      return { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq };
    });
    const { store, buffer, drain } = holed(sink);
    const sizes = (await standInStore(8).readAfter(0)).flatMap((r) => (r.kind === 'evidence' ? [Buffer.byteLength(JSON.stringify(r.record))] : []));
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(sink.seen.length).toBeGreaterThan(1), { timeout: 30_000, interval: 2 });
    // 1 and 2 are acknowledged, 3 to 5 are gone, and 6 to 8 wait.
    expect([buffer.ackedEvidenceSeq, buffer.headEvidenceSeq]).toEqual([5, 8]);
    expect(buffer.bytes).toBe(sizes[5]! + sizes[6]! + sizes[7]!);
  });

  const unreadable = (): KeptFileUnreadableError => new KeptFileUnreadableError(Object.assign(new Error('injected'), { code: 'EIO' }));

  it('the look before evidence is named as gone fails once, and no new evidence comes: it is made again, then the rest is sent', async () => {
    const store = standInStore(2);
    const read = store.readAfter.bind(store);
    let fails = 1;
    store.readAfter = async (seq, opts) => {
      if (opts?.fresh === true && fails-- > 0) throw unreadable();
      return (await read(seq, opts)).filter((r) => r.kind !== 'evidence' || r.record.evidenceSeq < 3 || r.record.evidenceSeq > 5);
    };
    const sink = fakeSink();
    const lines: string[] = [];
    const buffer = new EvidenceBuffer({ limitBytes: 1 << 30, log: (line) => lines.push(line) });
    const { drain } = drainOf(store, sink, { buffer });
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(2), { timeout: 30_000, interval: 2 });
    store.addEvidence(4);
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(6), { timeout: 30_000, interval: 2 });
    expect(sink.seen).toEqual([[1, 2], [6]]);
    expect(lines).toEqual([keptFileUnreadLine('EIO'), evidenceMissingLine(3, 5), KEPT_FILE_READ_AGAIN_LINE]);
  });

  it('a kept file that stays unreadable: only the copy that sends says so, once however often it tries, and once when it goes on', async () => {
    const store = standInStore(4);
    const sink = fakeSink();
    const lines: string[] = [];
    const buffer = new EvidenceBuffer({ limitBytes: 1 << 30, log: (line) => lines.push(line) });
    const duty = { held: false, lockHeld: true, fence: () => ({}) };
    const { drain } = drainOf(store, sink, { buffer, duty });
    await startBuffer(buffer, store);
    await drain.start();
    let failures = 0;
    store.failRead = () => ((failures += 1), unreadable());
    await vi.waitFor(() => expect(failures).toBeGreaterThan(3), { timeout: 30_000, interval: 2 });
    expect(lines).toEqual([]);
    duty.held = true;
    await drain.dutyStarted();
    const before = failures;
    await vi.waitFor(() => expect(failures).toBeGreaterThan(before + 3), { timeout: 30_000, interval: 2 });
    expect(lines).toEqual([keptFileUnreadLine('EIO')]);
    store.failRead = undefined;
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(4), { timeout: 30_000, interval: 2 });
    expect(lines).toEqual([keptFileUnreadLine('EIO'), KEPT_FILE_READ_AGAIN_LINE]);
  });

  it('the read of what is to be sent keeps the backoff: the polls in between read nothing of it again', async () => {
    const store = standInStore(4);
    const read = store.readAfter.bind(store);
    const reads = { toSend: 0, polls: 0 };
    let failing = false;
    store.readAfter = async (seq, opts) => {
      if (!failing) return read(seq, opts);
      if (seq > 0) return (reads.polls += 1), read(seq, opts);
      reads.toSend += 1;
      throw unreadable();
    };
    const duty = { held: false, lockHeld: true, fence: () => ({}) };
    const { buffer, drain } = drainOf(store, fakeSink(), { duty, pollMs: 2, backoffMs: { min: 3_600_000, max: 3_600_000 } });
    await startBuffer(buffer, store);
    await drain.start();
    failing = duty.held = true;
    await drain.dutyStarted();
    const polled = async (): Promise<void> => {
      const from = reads.polls;
      await vi.waitFor(() => expect(reads.polls).toBeGreaterThan(from + 10), { timeout: 30_000, interval: 2 });
    };
    await polled();
    const { toSend } = reads;
    expect(toSend).toBeGreaterThan(0);
    await polled();
    expect(reads.toSend).toBe(toSend);
  });

  it('the buffer: skipped evidence takes no room, also between records that wait; a journal that starts late costs nothing', async () => {
    const buffer = new EvidenceBuffer({ limitBytes: 1 << 30, log: () => undefined });
    await buffer.start({ freeBytes: async () => 1 << 30, ackedEvidenceSeq: 0 });
    buffer.skip(2_000_000_000);
    expect(buffer.ackedEvidenceSeq).toBe(2_000_000_000);
    buffer.observe(2_000_000_001, 10);
    buffer.skip(2_000_000_005);
    buffer.observe(2_000_000_006, 20);
    expect(buffer.bytes).toBe(30);
    buffer.ack(2_000_000_005);
    expect(buffer.bytes).toBe(20);
    buffer.ack(2_000_000_006);
    expect([buffer.bytes, buffer.headEvidenceSeq]).toEqual([0, 2_000_000_006]);
  });

  it('while the skip can\'t be recorded, nothing after it is sent; a start after it was recorded says it again and never goes back', async () => {
    const { store, hole, sink, lines, buffer, drain } = holed(fakeSink(async () => Promise.reject(new Error('down'))));
    store.state.set(SINK_POSITION_KEY, acked(2));
    let refused = 0;
    store.failCommit = () => new Error(`refused ${(refused += 1)}`);
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(refused).toBeGreaterThan(3), { timeout: 30_000, interval: 2 });
    expect(sink.seen).toEqual([]);
    delete store.failCommit;
    await vi.waitFor(() => expect(sink.seen.length).toBeGreaterThan(1), { timeout: 30_000, interval: 2 });
    await drain.stop();
    expect(store.state.get(SINK_POSITION_KEY)?.value).toEqual({ v: 0, evidenceSeq: 2, seq: 4, skipped: { evidenceSeq: 5, seq: 11 } });
    hole.gone = false;
    const later = fakeSink();
    const again = new EvidenceBuffer({ limitBytes: 1 << 30, log: (line) => lines.push(line) });
    const { drain: next } = drainOf(store, later, { buffer: again });
    await startBuffer(again, store);
    await next.start(readPosition(store.state.get(SINK_POSITION_KEY)));
    await vi.waitFor(() => expect(again.ackedEvidenceSeq).toBe(8), { timeout: 30_000, interval: 2 });
    expect(later.seen).toEqual([[6, 7, 8]]);
    expect(lines).toEqual([evidenceMissingLine(3, 5), evidenceMissingLine(3, 5)]);
  });

  it('a skip that was not recorded when the duty went is forgotten: the copy that takes it again looks from the stored position', async () => {
    const { store, hole, sink, lines, buffer } = holed();
    store.state.set(SINK_POSITION_KEY, acked(2));
    let fence: Record<string, number> = { epoch: 9 };
    const { drain } = drainOf(store, sink, { buffer, duty: { held: true, lockHeld: true, fence: () => fence } });
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(lines).toHaveLength(1), { timeout: 30_000, interval: 2 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sink.seen).toEqual([]);
    await drain.dutyStopped();
    fence = {};
    hole.gone = false;
    await drain.dutyStarted();
    await vi.waitFor(() => expect(store.state.get(SINK_POSITION_KEY)?.value).toEqual({ v: 0, evidenceSeq: 8, seq: 16 }), { timeout: 30_000, interval: 2 });
    expect(sink.seen.flat()).toEqual([3, 4, 5, 6, 7, 8]);
  });

  it.each([
    ['another copy sent it meanwhile', (store: ReturnType<typeof standInStore>) => void store.state.set(SINK_POSITION_KEY, acked(5)), [[6, 7, 8]]],
    ['it is there at the second look', (_store: ReturnType<typeof standInStore>, hole: { gone: boolean }) => void (hole.gone = false), [[3, 4, 5, 6, 7, 8]]],
  ])('looked at again after a catch-up, it is not gone: %s. Nothing is said or skipped', async (_, change, sent) => {
    const { store, hole, sink, lines, buffer, drain } = holed();
    store.state.set(SINK_POSITION_KEY, acked(2));
    store.catchUp = async () => change(store, hole);
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(8), { timeout: 30_000, interval: 2 });
    expect([sink.seen, lines, buffer.bytes]).toEqual([sent, [], 0]);
    expect(store.state.get(SINK_POSITION_KEY)?.value).toEqual({ v: 0, evidenceSeq: 8, seq: 16 });
  });
});

describe('20-11a: the final drain (draft §5.1 steps 4 and 5) and the stop (step 6)', () => {
  it('sends at once, without pacing, through the target; each position is committed durably before the next write; nothing past the target', async () => {
    const store = standInStore(5);
    const commits = recordingCommits(store);
    // One record acknowledged per write; the running drain then waits a minute to send again (pacing).
    const sink = fakeSink(async (batch) => ({ ackedThroughSeq: batch[0]!.evidenceSeq }));
    const { buffer, drain } = drainOf(store, sink, { sendIntervalMs: 60_000 });
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(1), { timeout: 30_000, interval: 5 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sink.seen).toHaveLength(1);
    const t0 = performance.now();
    const outcome = await drain.finish({ deadline: t0 + 10_000 });
    expect(performance.now() - t0).toBeLessThan(5_000);
    expect(outcome).toEqual({ target: 5, acked: 5 });
    expect(sink.seen).toEqual([[1, 2, 3, 4, 5], [2, 3, 4, 5], [3, 4, 5], [4, 5], [5]]);
    expect(readPosition(store.state.get(SINK_POSITION_KEY))).toEqual({ evidenceSeq: 5, seq: 10 });
    // The running drain's commit rides the next flush; every one of the final drain's is durable.
    expect(commits.opts[0]).toEqual({ durable: false });
    expect(commits.opts.slice(1)).toHaveLength(4);
    for (const opts of commits.opts.slice(1)) expect(opts?.durable).not.toBe(false);
    // A record committed after the target is the next holder's.
    store.addEvidence(1);
    expect(await drain.finish({ deadline: performance.now() + 10_000 })).toEqual({ target: 5, acked: 5 });
    expect(sink.seen).toHaveLength(5);
  });

  it('the running drain\'s work is waited for first; the flush runs before the target is fixed, so what it writes is sent', async () => {
    const store = standInStore(2);
    const sink = fakeSink();
    const { buffer, drain } = drainOf(store, sink);
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(2), { timeout: 30_000, interval: 5 });
    const order: string[] = [];
    const outcome = await drain.finish({
      deadline: performance.now() + 10_000,
      flush: async () => {
        order.push('flush');
        store.addEvidence(3);
      },
    });
    expect(order).toEqual(['flush']);
    expect(outcome).toEqual({ target: 5, acked: 5 });
    expect(sink.seen.flat()).toEqual([1, 2, 3, 4, 5]);
  });

  it('a failing sink is tried again after 100 ms, doubling, never past the deadline', async () => {
    const store = standInStore(3);
    const at: number[] = [];
    // Down from the start: the running drain's backoff is a minute, so every write after the first is the final drain's.
    const sink = fakeSink(async () => {
      at.push(performance.now());
      throw new Error('down');
    });
    const { buffer, drain } = drainOf(store, sink, { backoffMs: { min: 60_000, max: 60_000 } });
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(at).toHaveLength(1), { timeout: 30_000, interval: 5 });
    at.length = 0;
    const t0 = performance.now();
    const outcome = await drain.finish({ deadline: t0 + 1_000 });
    const took = performance.now() - t0;
    expect(outcome).toEqual({ target: 3, acked: 0 });
    // At 0, 100, 300 and 700 ms; the next would be at 1,500, past the deadline, so it ends there.
    expect(at).toHaveLength(4);
    const gaps = at.slice(1).map((t, i) => t - at[i]!);
    expect(gaps[0]).toBeGreaterThanOrEqual(95);
    expect(gaps[1]).toBeGreaterThanOrEqual(195);
    expect(gaps[2]).toBeGreaterThanOrEqual(395);
    expect(took).toBeGreaterThanOrEqual(690);
    expect(took).toBeLessThan(1_000 + 1_000);
    expect(drain.status().sinkFailures).toBe(5);
  });

  it('each write\'s timeout is the time left: a write still pending at the deadline is aborted, even one that ignores its signal', async () => {
    const store = standInStore(2);
    const signals: AbortSignal[] = [];
    let first = true;
    const sink = fakeSink((_batch, s) => {
      signals.push(s);
      // The running drain's first write fails at once; the final drain's never answers.
      if (first) {
        first = false;
        return Promise.reject(new Error('down'));
      }
      return new Promise(() => undefined);
    });
    // The sink's own timeout is far off: the deadline decides.
    const { buffer, drain } = drainOf(store, sink, { sinkTimeoutMs: 600_000, backoffMs: { min: 60_000, max: 60_000 } });
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(signals).toHaveLength(1), { timeout: 30_000, interval: 5 });
    const t0 = performance.now();
    expect(await drain.finish({ deadline: t0 + 300 })).toEqual({ target: 2, acked: 0 });
    expect(performance.now() - t0).toBeLessThan(300 + 1_000);
    expect(signals).toHaveLength(2);
    expect(signals[1]!.aborted).toBe(true);
    expect(store.state.get(SINK_POSITION_KEY)).toBeUndefined();
  });

  it('a running drain\'s write still out at the deadline is aborted; a stop with a deadline stops waiting for a sink that ignores the abort then', async () => {
    const store = standInStore(2);
    const signals: AbortSignal[] = [];
    const sink = fakeSink((_batch, s) => {
      signals.push(s);
      return new Promise(() => undefined);
    });
    const { buffer, drain } = drainOf(store, sink, { sinkTimeoutMs: 600_000 });
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(signals).toHaveLength(1), { timeout: 30_000, interval: 5 });
    const t0 = performance.now();
    expect(await drain.finish({ deadline: t0 + 200 })).toEqual({ target: 2, acked: 0 });
    expect(signals[0]!.aborted).toBe(true);
    // No time was left for a write of its own.
    expect(signals).toHaveLength(1);
    // 20-RV-4: the stop waits for the write the sink still runs, until its deadline (shutdown's start + D).
    await drain.stop({ deadline: t0 + 400 });
    expect(performance.now() - t0).toBeGreaterThanOrEqual(400 - 10);
    expect(performance.now() - t0).toBeLessThan(400 + 1_000);

    // Without a final drain: the stop aborts the write and waits for it until its deadline, not the sink's 600 s timeout.
    const other = standInStore(1);
    const hanging = fakeSink((_batch, s) => {
      signals.push(s);
      return new Promise(() => undefined);
    });
    const second = drainOf(other, hanging, { sinkTimeoutMs: 600_000 });
    await startBuffer(second.buffer, other);
    await second.drain.start();
    await vi.waitFor(() => expect(hanging.seen).toHaveLength(1), { timeout: 30_000, interval: 5 });
    const t1 = performance.now();
    await second.drain.stop({ deadline: t1 + 200 });
    expect(performance.now() - t1).toBeLessThan(200 + 1_000);
    expect(signals.at(-1)!.aborted).toBe(true);
  });

  it('ends when the drain duty is lost: nothing more is sent or recorded', async () => {
    const store = standInStore(4);
    const duty = { held: true, lockHeld: true, fence: (): Readonly<Record<string, number>> | null => (duty.held ? {} : null) };
    let writes = 0;
    const sink = fakeSink(async (batch) => {
      writes += 1;
      // The duty moves to another copy while the final drain's first write is out.
      if (writes === 2) duty.held = false;
      return { ackedThroughSeq: batch[0]!.evidenceSeq };
    });
    const { buffer, drain } = drainOf(store, sink, { duty, sendIntervalMs: 60_000 });
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(1), { timeout: 30_000, interval: 5 });
    const t0 = performance.now();
    expect(await drain.finish({ deadline: t0 + 10_000 })).toEqual({ target: 4, acked: 1 });
    expect(performance.now() - t0).toBeLessThan(5_000);
    expect(writes).toBe(2);
    expect(readPosition(store.state.get(SINK_POSITION_KEY)).evidenceSeq).toBe(1);
  });

  it('a journal that fails under the final drain\'s commit ends it (D9\'s failed state); nothing is recorded', async () => {
    const store = standInStore(3);
    let up = false;
    const sink = fakeSink(async (batch) => {
      if (!up) throw new Error('down');
      return { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq };
    });
    const { buffer, drain } = drainOf(store, sink, { backoffMs: { min: 60_000, max: 60_000 } });
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(sink.seen).toHaveLength(1), { timeout: 30_000, interval: 5 });
    // The sink answers now, but the journal fails under the position's commit.
    up = true;
    store.failCommit = () => new JournalFailedError({ op: 'fsync', code: 'EIO' } as never);
    const t0 = performance.now();
    expect(await drain.finish({ deadline: t0 + 10_000 })).toEqual({ target: 3, acked: 0 });
    expect(performance.now() - t0).toBeLessThan(5_000);
    expect(buffer.cause()).toBe('failed');
  });

  it('the stop: one promise for every call; the final drain\'s last acknowledgement goes to the checkpointer at the stop, then its close, by the deadline', async () => {
    const store = standInStore(3);
    const { calls, checkpoints } = checkpointCalls();
    const { buffer, drain } = drainOf(store, fakeSink(async (batch) => ({ ackedThroughSeq: batch[0]!.evidenceSeq })), { checkpoints, sendIntervalMs: 60_000 });
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(1), { timeout: 30_000, interval: 5 });
    expect(calls).toEqual(['acked 1']);
    expect(await drain.finish({ deadline: performance.now() + 10_000 })).toEqual({ target: 3, acked: 3 });
    // Nothing anchored while the final drain sends: one checkpoint attempt, at the stop.
    expect(calls).toEqual(['acked 1']);
    const stopping = drain.stop({ deadline: performance.now() + 5_000 });
    expect(drain.stop()).toBe(stopping);
    await stopping;
    expect(calls).toEqual(['acked 1', 'acked 3', 'close by deadline']);
    // A finish after the stop sends nothing.
    expect(await drain.finish({ deadline: performance.now() + 1_000 })).toEqual({ target: 3, acked: 3 });
  });
});

// ─── 20-RV-4: the stop and a sink write in flight ──────────────────────────────

describe('20-RV-4: the stop waits for a sink write in flight, and sets no timer it can\'t keep', () => {
  it('stop() without a deadline resolves only once a write in flight settled, one that ignores its abort included; the checkpointer closes after it; no TimeoutOverflowWarning', async () => {
    const warnings: string[] = [];
    const onWarning = (warning: Error): void => void warnings.push(warning.name);
    process.on('warning', onWarning);
    cleanups.push(() => void process.off('warning', onWarning));
    const store = standInStore(1);
    const events: string[] = [];
    let entered!: () => void;
    const writing = new Promise<void>((resolve) => (entered = resolve));
    // The write ignores its abort and settles 80 ms later.
    const sink = fakeSink(async (batch, s) => {
      entered();
      await new Promise((resolve) => setTimeout(resolve, 80));
      events.push(`write settled (aborted: ${s.aborted})`);
      return { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq };
    });
    const checkpoints = {
      acked: () => undefined,
      close: async () => void events.push('checkpointer closed'),
      metrics: () => ({ checkpoints: 0, checkpointFailures: 0, lastCheckpointSeq: null }),
    };
    const { buffer, drain } = drainOf(store, sink, { checkpoints, sinkTimeoutMs: 600_000 });
    await startBuffer(buffer, store);
    await drain.start();
    await writing;
    await drain.stop();
    events.push('stopped');
    // Node reports an overflowing timer on a later tick.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect({ events, overflow: warnings.includes('TimeoutOverflowWarning') }).toEqual({
      events: ['write settled (aborted: true)', 'checkpointer closed', 'stopped'],
      overflow: false,
    });
  });

  it('finding 2 (b): a stop that comes while the final drain records an acknowledgement waits for it: the position is committed, then anchored at the stop', async () => {
    const store = standInStore(3);
    const { calls, checkpoints } = checkpointCalls();
    let up = false;
    const sink = fakeSink(async (batch) => {
      if (!up) throw new Error('down');
      return { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq };
    });
    let acking: (() => void) | undefined;
    let ackReached!: () => void;
    const reached = new Promise<void>((resolve) => (ackReached = resolve));
    const { buffer, drain } = drainOf(store, sink, {
      checkpoints,
      backoffMs: { min: 60_000, max: 60_000 },
      // The final drain's acknowledgement waits here, between the sink's answer and the position's commit.
      beforeAck: () =>
        up
          ? new Promise<void>((resolve) => {
              acking = resolve;
              ackReached();
            })
          : Promise.resolve(),
    });
    await startBuffer(buffer, store);
    await drain.start();
    await vi.waitFor(() => expect(sink.seen).toHaveLength(1), { timeout: 30_000, interval: 5 });
    up = true;
    const finishing = drain.finish({ deadline: performance.now() + 10_000 });
    await reached;
    // The shutdown's step 6 comes now (its step 5 stopped waiting): the stop must not cut the commit short.
    const stopping = drain.stop({ deadline: performance.now() + 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    acking!();
    expect(await finishing).toEqual({ target: 3, acked: 3 });
    await stopping;
    expect(readPosition(store.state.get(SINK_POSITION_KEY))).toEqual({ evidenceSeq: 3, seq: 6 });
    expect(calls).toEqual(['acked 3', 'close by deadline']);
  });
});

// ─── Several copies: every reference file sink (19-12; I-5) ────────────────────

describe('I-5: a configured fileEvidenceSink has the default sink\'s protection across copies (19-12)', () => {
  it.each(['configured', 'default'] as const)(
    'I-5 (%s sink): a copy that regains the drain duty reads the files again, so what another copy wrote meanwhile is not written twice',
    async (which) => {
      const d = await deployment();
      const dir = which === 'configured' ? join(d.root, 'configured-evidence') : join(d.journalDir, 'evidence');
      const started = await d.start({
        ...(which === 'configured' ? { evidence: { sink: fileEvidenceSink({ dir }) } } : {}),
        // The test drives the duties' retries.
        journal: { duties: { timers: false } },
      });
      const duties = started.journal!.duties()!;
      const store = started.journal!.store()!;
      // The journal's evidence: the startup checkpoint, then each ping's authorized and completed records (the
      // completed one lands after the answer, so it is waited for: nothing else writes evidence here).
      await ping(started);
      await measuredThrough(started, 3);
      const first = await drained(started);
      expect(first).toBe(3);
      // Another copy takes the drain duty (a higher epoch): this copy stands by at its next retry.
      const epoch = (await store.get<{ epoch: number }>(dutyKey('drain')))!.value.epoch;
      await store.commit({ put: { [dutyKey('drain')]: { v: 0, epoch: epoch + 1, writer: 99, at: 1 } } });
      await duties.tick();
      expect(duties.held('drain')).toBe(false);
      await ping(started);
      await ping(started);
      const head = 7;
      await measuredThrough(started, head);
      // The other copy sends what followed to the same files, then stops before its position is recorded.
      const other = fileEvidenceSink({ dir });
      await other.write((await journalEvidence(started)).filter((r) => r.evidenceSeq > first), signal());
      await other.close();
      expect(sinkRecords(dir).map((r) => r.evidenceSeq)).toEqual(Array.from({ length: head }, (_, i) => i + 1));
      // The duty comes back: this copy sends again from the stored position, and its sink skips what the files hold.
      await duties.tick();
      expect(duties.held('drain')).toBe(true);
      expect(await drained(started)).toBe(head);
      expect(sinkRecords(dir).map((r) => r.evidenceSeq)).toEqual(Array.from({ length: head }, (_, i) => i + 1));
      expect(verifyEvidenceChain(sinkRecords(dir), { setting: SETTING }).ok).toBe(true);
    },
  );
});

describe('carry 22 (a): a configured fileEvidenceSink is served as it is (20-02)', () => {
  it('carry 22 (a): readEvidenceConfig returns the reference file sink itself, so the drain finds its reopen; and a copy that regains the drain duty reopens it with no reopen kept beside it', async () => {
    const d = await deployment();
    const dir = join(d.root, 'configured-evidence');
    const opened: string[] = [];
    const io: FileSinkIo = {
      mkdir: (path, options) => fsp.mkdir(path, options),
      readdir: (path) => fsp.readdir(path),
      open: (path, flags, mode) => (opened.push(`${flags} ${path.slice(dir.length + 1)}`), fsp.open(path, flags, mode)),
    };
    const sink = createFileEvidenceSink({ dir }, io);
    const started = await d.start({ evidence: { sink }, journal: { duties: { timers: false } } });
    expect(started.journal!.evidence.config.sink).toBe(sink);
    expect(Object.keys(started.journal!.evidence)).not.toContain('configuredFileSinkReopen');
    const duties = started.journal!.duties()!;
    const store = started.journal!.store()!;
    await ping(started);
    await measuredThrough(started, 3);
    expect(await drained(started)).toBe(3);
    // Another copy takes the drain duty; this copy stands by, then regains it.
    const epoch = (await store.get<{ epoch: number }>(dutyKey('drain')))!.value.epoch;
    await store.commit({ put: { [dutyKey('drain')]: { v: 0, epoch: epoch + 1, writer: 99, at: 1 } } });
    await duties.tick();
    expect(duties.held('drain')).toBe(false);
    await duties.tick();
    expect(duties.held('drain')).toBe(true);
    opened.length = 0;
    await ping(started);
    await measuredThrough(started, 5);
    expect(await drained(started)).toBe(5);
    // Reopened before its first send: the newest file is read again (r+, its torn tail cut), then appended to.
    expect(opened.slice(0, 2)).toEqual([`r+ ${evidenceFileName(1)}`, `a ${evidenceFileName(1)}`]);
    expect(sinkRecords(dir).map((r) => r.evidenceSeq)).toEqual([1, 2, 3, 4, 5]);
  });

  it('carry 22 (a): only the reference file sink is read as it is: an object with its fields copied is a sink of the user\'s, read into an adapter', () => {
    const sink = fileEvidenceSink({ dir: join(tmpdir(), 'mcpack-never-written') });
    const read = readEvidenceConfig({ sink }, true)!.sink!;
    expect(read).toBe(sink);
    expect(fileSinkReopen(read)).toBeDefined();
    const lookalike = { ...sink };
    const adapted = readEvidenceConfig({ sink: lookalike }, true)!.sink!;
    expect(adapted).not.toBe(lookalike);
    expect(Object.isFrozen(adapted)).toBe(true);
    expect(fileSinkReopen(adapted)).toBeUndefined();
  });
});

// ─── config.evidence (§6.1) ────────────────────────────────────────────────────

describe('config.evidence (§6.1)', () => {
  it('defaults, and refusals for each key', () => {
    expect(readEvidenceConfig(undefined, false)).toBeUndefined();
    expect(readEvidenceConfig(undefined, true)).toEqual({
      sink: undefined, bufferLimitBytes: DEFAULT_BUFFER_LIMIT_BYTES, checkpointIntervalMs: DEFAULT_CHECKPOINT_INTERVAL_MS, sinkTimeoutMs: DEFAULT_SINK_TIMEOUT_MS,
    });
    expect([DEFAULT_BUFFER_LIMIT_BYTES, DEFAULT_CHECKPOINT_INTERVAL_MS, DEFAULT_SINK_TIMEOUT_MS]).toEqual([268_435_456, 5_000, 10_000]);
    expect(() => readEvidenceConfig({}, false)).toThrow(EVIDENCE_NEEDS_JOURNAL);
    expect(() => readEvidenceConfig([], true)).toThrow('MCPack: config.evidence must be an object { sink?, bufferLimitBytes?, checkpointIntervalMs?, sinkTimeoutMs? }, but it is');
    expect(() => readEvidenceConfig(null, true)).toThrow('MCPack: config.evidence must be an object');
    expect(() => readEvidenceConfig({ bufferLimit: 1 }, true)).toThrow(
      'MCPack: config.evidence has the unknown key "bufferLimit"; it accepts "sink", "bufferLimitBytes", "checkpointIntervalMs", "sinkTimeoutMs".',
    );
    expect(() => readEvidenceConfig({ bufferLimitBytes: 16_777_215 }, true)).toThrow(
      'MCPack: config.evidence.bufferLimitBytes must be a whole number of bytes from 16777216 to 68719476736, but it is number 16777215.',
    );
    expect(() => readEvidenceConfig({ bufferLimitBytes: 68_719_476_737 }, true)).toThrow('config.evidence.bufferLimitBytes');
    expect(() => readEvidenceConfig({ bufferLimitBytes: '1' }, true)).toThrow('config.evidence.bufferLimitBytes');
    expect(() => readEvidenceConfig({ checkpointIntervalMs: 999 }, true)).toThrow(
      'MCPack: config.evidence.checkpointIntervalMs must be a whole number of milliseconds from 1000 to 600000, but it is number 999.',
    );
    expect(() => readEvidenceConfig({ sinkTimeoutMs: 99 }, true)).toThrow(
      'MCPack: config.evidence.sinkTimeoutMs must be a whole number of milliseconds from 100 to 600000, but it is number 99.',
    );
    expect(readEvidenceConfig({ bufferLimitBytes: 16_777_216, checkpointIntervalMs: 1_000, sinkTimeoutMs: 600_000 }, true)).toMatchObject({
      bufferLimitBytes: 16_777_216, checkpointIntervalMs: 1_000, sinkTimeoutMs: 600_000,
    });
  });

  it('a configured sink: each field read once into an adapter; shapes refused', async () => {
    const calls: string[] = [];
    const store = {
      location: 'remote' as const,
      destination: 's3://store/chain',
      append: async function (this: unknown) {
        calls.push(this === store ? 'append on store' : 'append');
        return { ok: true as const };
      },
      latest: async () => null,
    };
    const sink = {
      name: 'mine',
      destination: 's3://sink/records',
      checkpoints: store,
      write: async function (this: unknown, batch: readonly EvidenceRecord[]) {
        calls.push(this === sink ? 'write on sink' : 'write');
        return { ackedThroughSeq: batch.length };
      },
      close: async () => {
        calls.push('close');
      },
    };
    const read = readEvidenceConfig({ sink }, true)!.sink!;
    sink.write = async () => ({ ackedThroughSeq: -1 });
    expect(read).not.toBe(sink);
    expect(Object.isFrozen(read)).toBe(true);
    expect(await read.write([fakeRecord(1)], signal())).toEqual({ ackedThroughSeq: 1 });
    expect(await read.checkpoints!.append({} as Checkpoint, signal())).toEqual({ ok: true });
    expect(await read.checkpoints!.latest(signal())).toBeNull();
    expect(read.checkpoints!.location).toBe('remote');
    await read.close();
    expect(calls).toEqual(['write on sink', 'append on store', 'close']);
    expect(read.destination).toBe('s3://sink/records');
    expect(read.checkpoints!.destination).toBe('s3://store/chain');
    expect(readEvidenceConfig({ sink: { name: 'x', destination: 'x:y', write: async () => ({ ackedThroughSeq: 0 }), close: async () => undefined } }, true)!.sink!.checkpoints).toBeUndefined();

    const shape = 'MCPack: config.evidence.sink must be an EvidenceSink { name, write, close, checkpoints? }';
    expect(() => readEvidenceConfig({ sink: 'file' }, true)).toThrow(`${shape}, but it is`);
    expect(() => readEvidenceConfig({ sink: { name: '', write() {}, close() {} } }, true)).toThrow(
      'MCPack: config.evidence.sink.name must be a non-empty string of at most 128 characters.',
    );
    expect(() => readEvidenceConfig({ sink: { name: 'x'.repeat(129), write() {}, close() {} } }, true)).toThrow('sink.name');
    expect(() => readEvidenceConfig({ sink: { name: 'x', write: 1, close() {} } }, true)).toThrow(`${shape}: write and close must be functions.`);
    expect(() => readEvidenceConfig({ sink: { name: 'x', write() {} } }, true)).toThrow('write and close must be functions');
    const cpShape = "MCPack: config.evidence.sink.checkpoints must be a CheckpointStore { location: 'local' | 'remote', append, latest }";
    expect(() => readEvidenceConfig({ sink: { name: 'x', write() {}, close() {}, checkpoints: 3 } }, true)).toThrow(`${cpShape}, but it is number 3.`);
    expect(() => readEvidenceConfig({ sink: { name: 'x', write() {}, close() {}, checkpoints: { location: 'cloud', append() {}, latest() {} } } }, true)).toThrow(`${cpShape}.`);
    expect(() => readEvidenceConfig({ sink: { name: 'x', write() {}, close() {}, checkpoints: { location: 'local', append() {} } } }, true)).toThrow(`${cpShape}.`);
  });

  it('a served deployment refuses evidence without a journal, and a bad key, at startup', async () => {
    const calls = { count: 0 };
    await expect(createMCPackServer({ name: 'x', version: '1', tools: tools(calls), allowAll: true, evidence: {} } as never)).rejects.toThrow(EVIDENCE_NEEDS_JOURNAL);
    const d = await deployment();
    await expect(d.start({ evidence: { sinkTimeoutMs: 5 } })).rejects.toThrow('config.evidence.sinkTimeoutMs');
  });

  it('a startup whose free-space reading fails is refused; the same configuration starts again', async () => {
    const d = await deployment();
    await expect(d.start({ io: { freeBytes: async () => Promise.reject(new Error('statfs failed')) } })).rejects.toThrow('statfs failed');
    const started = await d.start();
    expect(evidence(started)).toMatchObject({ profile: 'facts', bufferLimitBytes: DEFAULT_BUFFER_LIMIT_BYTES, atLimit: false, checkpoints: 0, checkpointFailures: 0, lastCheckpointSeq: null, gapRecords: 0 });
  });

  it('a repaired torn tail counts in gapRecords; a sink whose close fails still lets the journal close', async () => {
    const d = await deployment();
    const sink = { ...fakeSink(), close: async () => Promise.reject(new Error('close failed')) };
    const first = await d.start({ evidence: { sink } });
    await ping(first);
    expect(first.journal!.evidence.drain()).toBeDefined();
    first.handle.destroy();
    await first.journal!.close();
    // A torn tail: NUL bytes after the last batch, repaired (quarantined, with a gap record) at the next start.
    const { appendFileSync } = await import('node:fs');
    appendFileSync(join(d.journalDir, 'journal'), Buffer.alloc(64));
    // The default sink after the test's own: another configuration (21A-03), so generation 2.
    const second = await d.start({ generation: 2 });
    expect(evidence(second).gapRecords).toBe(1);
    const gaps = (await journalEvidence(second)).filter((r) => r.phase === 'gap');
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ cause: 'torn_tail' });
  });

  it('the default sink writes under <journal.dir>/evidence (§1, §6.3), and the §10 names are exported', async () => {
    const d = await deployment();
    const started = await d.start();
    await ping(started);
    const head = await drained(started);
    expect(sinkRecords(join(d.journalDir, 'evidence')).map((r) => r.evidenceSeq)).toEqual(Array.from({ length: head }, (_, i) => i + 1));
    expect(statSync(join(d.journalDir, 'evidence')).mode & 0o777).toBe(0o700);
    expect(typeof publicApi.fileEvidenceSink).toBe('function');
    expect(typeof publicApi.verifyEvidenceChain).toBe('function');
    expect('memoryCheckpointStore' in publicApi).toBe(false);
  });
});

// ─── Evidence numbers used again: a served deployment (Phase 22) ──────────────

describe('after an accepted truncation: docs/evidence.md, "Accepting the loss"', () => {
  const journalOf = (d: Deployment): string => join(d.journalDir, 'journal');
  const sinkOf = (d: Deployment): string => join(d.journalDir, 'evidence');

  /** Where each batch of the journal starts. */
  function batchOffsets(bytes: Buffer): number[] {
    const offsets: number[] = [];
    for (let at = 0; at < bytes.length; ) {
      const decoded = decodeHeader(bytes.subarray(at, at + HEADER_BYTES));
      if (!decoded.ok) throw new Error(`no batch at ${at}`);
      offsets.push(at);
      at += HEADER_BYTES + decoded.header.payloadBytes;
    }
    return offsets;
  }

  const stop = async (started: Assembled): Promise<void> => {
    await started.handle.destroy();
    await started.journal!.close();
  };

  const refusalOf = async (starting: Promise<unknown>): Promise<string> => starting.then(() => 'it started', (error: unknown) => (error as Error).message);

  /** Run the accept-truncation command the refused start prints. */
  async function acceptAsPrinted(d: Deployment): Promise<void> {
    const line = (await refusalOf(d.start())).split('\n').find((l) => l.trim().startsWith('mcpack journal accept-truncation '))!;
    let out = '';
    const io = { stdout: { write: (text: string) => (out += text) }, stderr: { write: (text: string) => (out += text) } };
    expect(await runMcpackCli([...line.trim().split(' ').slice(1), '--yes'], io), out).toBe(0);
  }

  it('a cut in the middle: with only checkpoints.jsonl aside the sink refuses, says so once, and calls go on; with the directory aside the gap record and all after it are stored', async () => {
    const d = await deployment();
    const first = await d.start();
    for (let i = 0; i < 12; i += 1) await ping(first, i);
    const heldThrough = await drained(first);
    await stop(first);
    const bytes = readFileSync(journalOf(d));
    const offsets = batchOffsets(bytes);
    bytes[offsets[Math.floor(offsets.length / 2)]! + HEADER_BYTES + 5]! ^= 1;
    writeFileSync(journalOf(d), bytes);
    await acceptAsPrinted(d);
    expect(await refusalOf(d.start())).toContain("but the checkpoint store's latest checkpoint is seq");

    // Half of the procedure.
    renameSync(join(sinkOf(d), CHECKPOINTS_FILE), join(sinkOf(d), `${CHECKPOINTS_FILE}.old`));
    const lines: string[] = [];
    const refusing = await d.start({ io: { log: (line) => lines.push(line) } });
    const gapSeq = (await journalEvidence(refusing)).find((r) => r.phase === 'gap')!.evidenceSeq;
    expect(gapSeq).toBeLessThan(heldThrough);
    for (let i = 0; i < 3; i += 1) expect((await ping(refusing, i)).isError).not.toBe(true);
    await vi.waitFor(() => expect(evidence(refusing).sinkFailures).toBeGreaterThan(3), { timeout: 30_000, interval: 10 });
    expect(lines.filter((line) => line.includes('holds another record with evidenceSeq'))).toHaveLength(1);
    expect(evidence(refusing).ackedThroughEvidenceSeq).toBeLessThan(gapSeq);
    expect(evidence(refusing).bufferBytes).toBeGreaterThan(0);
    expect(sinkRecords(sinkOf(d)).map((r) => [r.evidenceSeq, r.phase === 'gap'])).toEqual(Array.from({ length: heldThrough }, (_, i) => [i + 1, false]));
    await stop(refusing);

    // All of it.
    renameSync(sinkOf(d), `${sinkOf(d)}.before`);
    const going = await d.start();
    await ping(going);
    const head = await drained(going);
    const now = sinkRecords(sinkOf(d));
    const from = now[0]!.evidenceSeq;
    expect(from).toBeLessThanOrEqual(gapSeq);
    expect(now).toEqual((await journalEvidence(going)).slice(from - 1));
    expect(now[now.length - 1]!.evidenceSeq).toBe(head);
    expect(now.find((r) => r.evidenceSeq === gapSeq)).toMatchObject({ phase: 'gap', cause: 'accepted_truncation' });
    expect(verifyEvidenceChain(now, { setting: SETTING })).toMatchObject({ ok: true });
    expect(verifyEvidenceChain([...sinkRecords(`${sinkOf(d)}.before`).slice(0, from - 1), ...now], { setting: SETTING })).toMatchObject({ ok: true, records: head });
  }, 60_000);

  // With journal.kept (docs/journal.md): evidence the sink isn't known to have is only in that file.
  const keptOf = (d: Deployment): string => join(d.journalDir, KEPT_FILE);
  const neverRecorded = async (): Promise<void> => Promise.reject(new Error('killed before the position was recorded'));

  /**
   * A compacted journal whose `journal.kept` waits: the sink stored all of it, but what it got after the first run was
   * never recorded as acknowledged. `cut`: the snapshot is then cut to its first batch, so the compaction record and the
   * position are lost, and the operator accepts it. Resolves with the kept file and the last number the sink holds.
   */
  async function keptWaits(d: Deployment, cut: boolean): Promise<{ readonly kept: Buffer; readonly heldThrough: number }> {
    const first = await d.start();
    await ping(first);
    // Over 4 MiB of state before `mcpack/` in key order, so both are in the snapshot's second batch.
    const pad = 'x'.repeat(10_000);
    for (let i = 0; i < 480; i += 80) {
      expect(await first.journal!.store()!.commit({ put: Object.fromEntries(Array.from({ length: 80 }, (_, n) => [`aa/${i + n}`, { v: 0, pad }])) })).toEqual({ ok: true });
    }
    await drained(first);
    await stop(first);
    const second = await d.start({ io: { beforeAck: neverRecorded } });
    for (let i = 0; i < 3; i += 1) await ping(second, i);
    await second.journal!.store()!.flush();
    expect(await second.journal!.store()!.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true, keptFile: true });
    for (let i = 0; i < 3; i += 1) await ping(second, i);
    await second.journal!.store()!.flush();
    const heldThrough = await measured(second);
    await vi.waitFor(() => expect(sinkRecords(sinkOf(d)).at(-1)!.evidenceSeq).toBe(heldThrough), { timeout: 30_000, interval: 10 });
    await stop(second);
    const kept = readFileSync(keptOf(d));
    if (cut) {
      const bytes = readFileSync(journalOf(d));
      writeFileSync(journalOf(d), bytes.subarray(0, batchOffsets(bytes)[1]!));
      await acceptAsPrinted(d);
    }
    return { kept, heldThrough };
  }

  /** A start whose operator lines are kept. */
  const startLogged = async (d: Deployment, io: EvidenceIo = {}): Promise<{ readonly gate: Assembled; readonly lines: string[] }> => {
    const lines: string[] = [];
    return { gate: await d.start({ io: { ...io, log: (line) => lines.push(line) } }), lines };
  };
  const checkpointsAside = (d: Deployment): void => renameSync(join(sinkOf(d), CHECKPOINTS_FILE), join(sinkOf(d), `${CHECKPOINTS_FILE}.old`));
  const refusals = (lines: readonly string[]): string[] => lines.filter((line) => line.includes('the evidence file sink in'));
  const numbers = (records: readonly EvidenceRecord[]): number[] => records.map((r) => r.evidenceSeq);
  const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

  it('a cut inside a compaction snapshot while journal.kept waits: the sink left in place refuses, and the file stays; with the directory aside, what the file still had to send is stored with the gap record, and the file goes', async () => {
    const d = await deployment();
    const { kept, heldThrough } = await keptWaits(d, true);
    expect(await refusalOf(d.start())).toContain('checkpoint');

    checkpointsAside(d);
    const { gate: refusing, lines } = await startLogged(d);
    expect(lines).toContain(KEPT_FILE_UNRECORDED_LINE);
    const gapSeq = (await journalEvidence(refusing)).find((r) => r.phase === 'gap')!.evidenceSeq;
    expect(gapSeq).toBeLessThanOrEqual(heldThrough);
    await ping(refusing);
    await vi.waitFor(() => expect(evidence(refusing).sinkFailures).toBeGreaterThan(3), { timeout: 30_000, interval: 10 });
    expect(refusals(lines)).toEqual([expect.stringContaining(`holds another record with evidenceSeq ${gapSeq} `)]);
    const recorded = evidence(refusing).ackedThroughEvidenceSeq;
    expect(recorded).toBeGreaterThan(0);
    // The file has evidence after the recorded position: nothing of it counts as sent, though the sink does hold it.
    expect(recorded).toBeLessThan(gapSeq - 2);
    await refusing.journal!.compaction()!.tick();
    expect(readFileSync(keptOf(d)).equals(kept)).toBe(true);
    expect(numbers(sinkRecords(sinkOf(d)))).toEqual(range(1, heldThrough));
    await stop(refusing);
    expect(readFileSync(keptOf(d)).equals(kept)).toBe(true);

    renameSync(sinkOf(d), `${sinkOf(d)}.before`);
    const { gate: going, lines: after } = await startLogged(d);
    await ping(going);
    const head = await drained(going);
    const now = sinkRecords(sinkOf(d));
    expect(numbers(now)).toEqual(range(recorded + 1, head));
    expect(now.find((r) => r.evidenceSeq === gapSeq)).toMatchObject({ phase: 'gap', cause: 'accepted_truncation' });
    expect(after.filter((line) => line.includes("won't be sent") || line.includes('the evidence file sink'))).toEqual([]);
    expect(verifyEvidenceChain([...sinkRecords(`${sinkOf(d)}.before`).slice(0, recorded), ...now], { setting: SETTING })).toMatchObject({ ok: true, records: head });
    await going.journal!.compaction()!.tick();
    expect(existsSync(keptOf(d))).toBe(false);
  }, 60_000);

  it.each([
    ['the snapshot whole', false],
    ['the snapshot cut', true],
  ])('a journal.kept that can\'t be read, %s: every start is refused and changes nothing, with the evidence directory in place or aside; readable again, all it had to send reaches the new directory', async (_, cut) => {
    const d = await deployment();
    const { kept } = await keptWaits(d, cut);
    checkpointsAside(d);
    const unreadable: RawFs = { ...nodeRawFs, open: async (path, ...rest) => (path === keptOf(d) ? Promise.reject(Object.assign(new Error('injected'), { code: 'EACCES' })) : nodeRawFs.open(path, ...rest)) };
    const journal = readFileSync(journalOf(d));
    const held = sinkRecords(sinkOf(d));
    expect(await refusalOf(d.start({ journal: { raw: unreadable } }))).toBe(keptFileUnreadableMessage('EACCES'));
    expect(sinkRecords(sinkOf(d))).toEqual(held);
    renameSync(sinkOf(d), `${sinkOf(d)}.before`);
    expect(await refusalOf(d.start({ journal: { raw: unreadable } }))).toBe(keptFileUnreadableMessage('EACCES'));
    expect(readFileSync(journalOf(d)).equals(journal)).toBe(true);
    expect(readFileSync(keptOf(d)).equals(kept)).toBe(true);

    const { gate, lines } = await startLogged(d);
    const from = evidence(gate).ackedThroughEvidenceSeq + 1;
    await ping(gate);
    const head = await drained(gate);
    const now = sinkRecords(sinkOf(d));
    expect(numbers(now)).toEqual(range(now[0]!.evidenceSeq, head));
    expect(now[0]!.evidenceSeq).toBeLessThanOrEqual(from);
    expect(lines.filter((line) => line.includes("won't be sent"))).toEqual([]);
    expect(verifyEvidenceChain([...held.slice(0, now[0]!.evidenceSeq - 1), ...now], { setting: SETTING })).toMatchObject({ ok: true, records: head });
  }, 60_000);

  it('journal.kept away at a start that is killed before the position is on disk, then put back: its evidence is named as not sent, the sink is never asked to vouch for it, and the file stays', async () => {
    const d = await deployment();
    const { kept } = await keptWaits(d, false);
    renameSync(sinkOf(d), `${sinkOf(d)}.before`);
    renameSync(keptOf(d), join(d.root, 'kept.aside'));
    const { gate: killed, lines } = await startLogged(d, { beforeAck: neverRecorded });
    await ping(killed);
    await vi.waitFor(() => expect(sinkRecords(sinkOf(d)).length).toBeGreaterThan(1), { timeout: 30_000, interval: 10 });
    await stop(killed);
    const from = sinkRecords(sinkOf(d))[0]!.evidenceSeq;
    const missing = lines.filter((line) => line.includes("won't be sent"));
    expect(missing).toEqual([expect.stringContaining(`to ${from - 1} won't be sent`)]);

    renameSync(join(d.root, 'kept.aside'), keptOf(d));
    const { gate: back, lines: again } = await startLogged(d);
    await ping(back);
    const head = await drained(back);
    expect(numbers(sinkRecords(sinkOf(d)))).toEqual(range(from, head));
    expect(evidence(back).sinkFailures).toBe(0);
    expect(again.filter((line) => line.includes("won't be sent") || line.includes('was sent:'))).toEqual([KEPT_FILE_UNKNOWN_LINE, ...missing]);
    await back.journal!.compaction()!.tick();
    expect(readFileSync(keptOf(d)).equals(kept)).toBe(true);
  }, 60_000);

  it('evidence skipped and a sink that refuses what follows: both are said at each start, the skip is no acknowledgement, and the kept file put back stays, also once the procedure is followed', async () => {
    const d = await deployment();
    const { kept, heldThrough } = await keptWaits(d, true);
    renameSync(keptOf(d), join(d.root, 'kept.aside'));
    checkpointsAside(d);
    const { gate: refusing, lines } = await startLogged(d);
    const inJournal = await journalEvidence(refusing);
    const from = inJournal[0]!.evidenceSeq;
    const gapSeq = inJournal.find((r) => r.phase === 'gap')!.evidenceSeq;
    const both = async (gate: Assembled, said: readonly string[]): Promise<void> => {
      await vi.waitFor(() => expect(evidence(gate).sinkFailures).toBeGreaterThan(3), { timeout: 30_000, interval: 10 });
      expect(said.filter((line) => line.includes("won't be sent"))).toEqual([evidenceMissingLine(1, from - 1)]);
      expect(refusals(said)).toEqual([expect.stringContaining(`holds another record with evidenceSeq ${gapSeq} `)]);
      expect((await gate.journal!.store()!.get(SINK_POSITION_KEY))?.value).toMatchObject({ evidenceSeq: 0, skipped: { evidenceSeq: from - 1 } });
      expect(numbers(sinkRecords(sinkOf(d)))).toEqual(range(1, heldThrough));
    };
    await both(refusing, lines);
    await stop(refusing);

    renameSync(join(d.root, 'kept.aside'), keptOf(d));
    const { gate: again, lines: said } = await startLogged(d);
    await both(again, said);
    expect(said).toContain(KEPT_FILE_UNKNOWN_LINE);
    await again.journal!.compaction()!.tick();
    await stop(again);

    renameSync(sinkOf(d), `${sinkOf(d)}.before`);
    const { gate: going, lines: after } = await startLogged(d);
    await ping(going);
    const head = await drained(going);
    // What the file has isn't sent from it any more: it is named, and the file is still there to be read.
    expect(numbers(sinkRecords(sinkOf(d)))).toEqual(range(from, head));
    expect(after).toEqual(expect.arrayContaining([KEPT_FILE_UNKNOWN_LINE, evidenceMissingLine(1, from - 1)]));
    expect(refusals(after)).toEqual([]);
    await going.journal!.compaction()!.tick();
    expect(readFileSync(keptOf(d)).equals(kept)).toBe(true);
  }, 60_000);
});

// ─── A lost position: a served deployment (Phase 22) ──────────────────────────

it('a cut inside a compaction snapshot that lost the sink\'s position, without journal.kept: the gate starts, says what it can\'t send, and sends the rest, the gap record included', async () => {
  const d = await deployment();
  const journal = join(d.journalDir, 'journal');
  const sink = join(d.journalDir, 'evidence');
  const first = await d.start();
  await ping(first);
  // Over 4 MiB of state before `mcpack/` in key order, so the position is in the snapshot's second batch.
  const store = first.journal!.store()!;
  const pad = 'x'.repeat(10_000);
  for (let i = 0; i < 480; i += 80) {
    expect(await store.commit({ put: Object.fromEntries(Array.from({ length: 80 }, (_, n) => [`aa/${i + n}`, { v: 0, pad }])) })).toEqual({ ok: true });
  }
  await drained(first);
  // The drain counts its position as recorded while that is still queued (`durable: false`). A compaction that came
  // before the writer's idle flush would rightly keep journal.kept for it, and this test is about a journal without one.
  await store.flush();
  expect(await store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true, keptFile: false });
  await first.handle.destroy();
  await first.journal!.close();
  const bytes = readFileSync(journal);
  const header = decodeHeader(bytes.subarray(0, HEADER_BYTES));
  writeFileSync(journal, bytes.subarray(0, HEADER_BYTES + (header.ok ? header.header.payloadBytes : 0)));
  // The command the refused start prints.
  const refusal = await d.start().then(() => 'it started', (error: unknown) => (error as Error).message);
  const line = refusal.split('\n').find((l) => l.trim().startsWith('mcpack journal accept-truncation '))!;
  const quiet = { stdout: { write: () => undefined }, stderr: { write: () => undefined } };
  expect(await runMcpackCli([...line.trim().split(' ').slice(1), '--yes'], quiet)).toBe(0);
  renameSync(sink, `${sink}.before`);

  const lines: string[] = [];
  const going = await d.start({ io: { log: (l) => lines.push(l) } });
  await ping(going);
  const head = await drained(going);
  const now = sinkRecords(sink);
  const from = now[0]!.evidenceSeq;
  expect(from).toBeGreaterThan(1);
  expect(lines).toContain(evidenceMissingLine(1, from - 1));
  expect(now[now.length - 1]!.evidenceSeq).toBe(head);
  expect(now.map((r) => r.phase)).toContain('gap');
  // What the old sink had before it and the new files are one chain: nothing between them is missing.
  expect(verifyEvidenceChain([...sinkRecords(`${sink}.before`).slice(0, from - 1), ...now], { setting: SETTING })).toMatchObject({ ok: true, records: head });
}, 60_000);

// ─── readFileSinkRecords (20-12b; 20-CONTRACTS-DRAFT §5.4) ───────────────────

describe('readFileSinkRecords (20-CONTRACTS-DRAFT §5.4)', () => {
  const { readFileSinkRecords } = publicApi;
  const seqs = (records: readonly unknown[]): unknown[] => records.map((r) => (r as { evidenceSeq?: unknown }).evidenceSeq);

  it('FR-1: drops a torn last line of the newest file: a write the sink never acknowledged', async () => {
    const dir = join(await tempDir(), 'sink');
    const sink = fileEvidenceSink({ dir, maxFileBytes: 300 });
    expect(await sink.write([fakeRecord(1, 200), fakeRecord(2, 150), fakeRecord(3, 10)], signal())).toEqual({ ackedThroughSeq: 3 });
    await sink.close();
    expect(readdirSync(dir).filter((name) => name.startsWith('evidence-')).sort()).toEqual([evidenceFileName(1), evidenceFileName(2)]);
    // Record 4 cut short by a crash: part of its line, with no line end.
    appendFileSync(join(dir, evidenceFileName(2)), '{"evidenceSeq":4,"seq":8,"pad":"xx');
    expect(seqs(await readFileSinkRecords(dir))).toEqual([1, 2, 3]);
  });

  it('FR-2: rejects a torn line anywhere else, naming the file and the line number, never the line', async () => {
    const dir = await tempDir();
    const file = join(dir, evidenceFileName(1));
    writeFileSync(file, `${JSON.stringify(fakeRecord(1))}\n{"evidenceSeq":2,"note":"SENTINEL-torn-line\n${JSON.stringify(fakeRecord(3))}\n`);
    const error = await readFileSinkRecords(dir).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toBe(`MCPack: line 2 of the evidence file ${JSON.stringify(file)} isn't a JSON object.`);
    expect(String(error?.stack)).not.toContain('SENTINEL');
  });

  /** The rejection of `promise`, which must reject. */
  const rejection = (promise: Promise<unknown>): Promise<Error> =>
    promise.then(
      () => {
        throw new Error('expected a rejection');
      },
      (e: unknown) => e as Error,
    );

  it('FR-3: a served deployment\'s records, written through several files, read back in order and pass verifyEvidenceChain', async () => {
    const d = await deployment();
    const dir = join(d.root, 'sink');
    const started = await d.start({ evidence: { sink: fileEvidenceSink({ dir, maxFileBytes: 4_096 }) } });
    for (let i = 0; i < 12; i += 1) await ping(started, i);
    const head = await drained(started);
    expect(readdirSync(dir).filter((name) => name.startsWith('evidence-')).length).toBeGreaterThan(2);
    const records = await readFileSinkRecords(dir);
    expect(seqs(records)).toEqual(Array.from({ length: head }, (_, i) => i + 1));
    expect(records).toEqual(sinkRecords(dir));
    expect(verifyEvidenceChain(records, { setting: SETTING })).toMatchObject({ ok: true, records: head });
    expect(Object.isFrozen(records)).toBe(true);
    // From a later point: the rest, which verify after the record before them.
    const k = 5;
    const rest = await readFileSinkRecords(dir, { afterEvidenceSeq: k });
    expect(seqs(rest)).toEqual(Array.from({ length: head - k }, (_, i) => k + 1 + i));
    const before = records[k - 1] as EvidenceRecord;
    expect(verifyEvidenceChain(rest, { setting: SETTING, after: { evidenceSeq: before.evidenceSeq, hash: before.hash } })).toMatchObject({ ok: true, records: head - k });
    expect(await readFileSinkRecords(dir, { afterEvidenceSeq: head })).toEqual([]);
    // The public entry exports it.
    expect(readFileSinkRecords).toBe((await import('../src/evidence/file-sink-reader.js')).readFileSinkRecords);
  });

  it('FR-4: files are read in name order; only the newest file\'s unended last line is dropped, an older file\'s is read as a line', async () => {
    const dir = await tempDir();
    const line = (seq: number): string => `${JSON.stringify(fakeRecord(seq))}\n`;
    // Written newest first: the order is the names', not the files' creation.
    writeFileSync(join(dir, evidenceFileName(10)), `${line(10)}${line(11)}${JSON.stringify(fakeRecord(12))}`);
    writeFileSync(join(dir, evidenceFileName(4)), `${line(4)}${line(5)}${line(6)}`);
    // An older file whose last line is whole but has no line end: kept (it is a JSON object).
    writeFileSync(join(dir, evidenceFileName(1)), `${line(1)}${line(2)}${JSON.stringify(fakeRecord(3))}`);
    // CRLF line ends parse too (JSON allows the \r).
    writeFileSync(join(dir, evidenceFileName(7)), `${JSON.stringify(fakeRecord(7))}\r\n${line(8)}${line(9)}`);
    // The newest file's whole but unended last record (12) is dropped, as the sink would cut it.
    expect(seqs(await readFileSinkRecords(dir))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    // Torn mid-way in an older file: refused, by its own line number.
    const older = join(dir, evidenceFileName(4));
    writeFileSync(older, `${line(4)}${line(5)}{"evidenceSeq":6,"pad":"SENTINEL-older-tail`);
    const error = await rejection(readFileSinkRecords(dir));
    expect(error.message).toBe(`MCPack: line 3 of the evidence file ${JSON.stringify(older)} isn't a JSON object.`);
    expect([error.cause, String(error.stack).includes('SENTINEL')]).toEqual([undefined, false]);
  });

  it('FR-5: any line that isn\'t a JSON object rejects, naming the file and line only; the line\'s contents never appear', async () => {
    const bad: [string, Uint8Array | string][] = [
      ['an array', '["SENTINEL-array"]'],
      ['a string', '"SENTINEL-string"'],
      ['a number', '12345'],
      ['null', 'null'],
      ['an empty line', ''],
      ['not JSON', '{SENTINEL-not-json}'],
      ['two values', '{"a":"SENTINEL-two"} {"b":1}'],
      ['a byte order mark', '\ufeff{"a":"SENTINEL-bom"}'],
      ['bytes that are not UTF-8', Buffer.concat([Buffer.from('{"a":"SENTINEL-'), Buffer.from([0xc3, 0x28]), Buffer.from('"}')])],
    ];
    for (const [what, content] of bad) {
      for (const where of ['newest', 'older'] as const) {
        const dir = await tempDir();
        const target = join(dir, evidenceFileName(where === 'older' ? 1 : 3));
        writeFileSync(join(dir, evidenceFileName(1)), `${JSON.stringify(fakeRecord(1))}\n`);
        writeFileSync(join(dir, evidenceFileName(3)), `${JSON.stringify(fakeRecord(3))}\n`);
        writeFileSync(target, Buffer.concat([readFileSync(target), Buffer.from(content), Buffer.from('\n'), Buffer.from(`${JSON.stringify(fakeRecord(9))}\n`)]));
        const error = await rejection(readFileSinkRecords(dir));
        expect(error.message, `${what} in the ${where} file`).toBe(`MCPack: line 2 of the evidence file ${JSON.stringify(target)} isn't a JSON object.`);
        expect(String(error.stack)).not.toContain('SENTINEL');
        expect(error.cause).toBeUndefined();
      }
    }
  });

  it('FR-6: a missing or unreadable directory rejects; one without evidence files gives []; other files are ignored', async () => {
    const dir = await tempDir();
    const missing = join(dir, 'missing');
    expect((await rejection(readFileSinkRecords(missing))).message).toBe(`MCPack: the evidence directory ${JSON.stringify(missing)} doesn't exist.`);
    const plain = join(dir, 'plain');
    writeFileSync(plain, 'x');
    expect((await rejection(readFileSinkRecords(plain))).message).toBe(`MCPack: the evidence directory ${JSON.stringify(plain)} can't be read (ENOTDIR).`);
    expect(await readFileSinkRecords(dir)).toEqual([]);
    // checkpoints.jsonl, names with other digit counts, other names: never read, whatever they hold.
    writeFileSync(join(dir, CHECKPOINTS_FILE), 'not a record\n');
    for (const name of ['evidence-1.jsonl', 'evidence-00000000000000001.jsonl', 'evidence-0000000000000001.json', 'notes.txt', `${evidenceFileName(1)}.bak`]) writeFileSync(join(dir, name), 'SENTINEL\n');
    expect(await readFileSinkRecords(dir)).toEqual([]);
    // An evidence name that isn't a readable file.
    mkdirSync(join(dir, evidenceFileName(1)));
    expect((await rejection(readFileSinkRecords(dir))).message).toBe(`MCPack: the evidence file ${JSON.stringify(join(dir, evidenceFileName(1)))} can't be read (EISDIR).`);
  });

  it('FR-7: afterEvidenceSeq is a whole number from 0; records without a numeric evidenceSeq are kept', async () => {
    const dir = await tempDir();
    writeFileSync(join(dir, evidenceFileName(1)), [1, 2, 3].map((seq) => `${JSON.stringify(fakeRecord(seq))}\n`).join('') + '{"evidenceSeq":"2"}\n{"note":"no seq"}\n');
    expect(seqs(await readFileSinkRecords(dir, { afterEvidenceSeq: 0 }))).toEqual([1, 2, 3, '2', undefined]);
    expect(seqs(await readFileSinkRecords(dir, {}))).toEqual([1, 2, 3, '2', undefined]);
    expect(seqs(await readFileSinkRecords(dir, { afterEvidenceSeq: 2 }))).toEqual([3, '2', undefined]);
    expect(seqs(await readFileSinkRecords(dir, { afterEvidenceSeq: 100 }))).toEqual(['2', undefined]);
    const refused: [unknown, string][] = [
      [-1, 'number -1'],
      [1.5, 'number 1.5'],
      ['3', 'the string "3"'],
      [Number.NaN, 'number NaN'],
      [Number.POSITIVE_INFINITY, 'number Infinity'],
      [2 ** 53, 'number 9007199254740992'],
      [null, 'null'],
    ];
    for (const [value, described] of refused) {
      const error = await rejection(readFileSinkRecords(dir, { afterEvidenceSeq: value as number }));
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toBe(`MCPack: readFileSinkRecords' afterEvidenceSeq must be a whole number from 0, but it is ${described}.`);
    }
    for (const [options, described] of [[null, 'null'], [5, 'number 5'], [[], 'an array']] as const) {
      expect((await rejection(readFileSinkRecords(dir, options as never))).message).toBe(
        `MCPack: readFileSinkRecords' options must be an object { afterEvidenceSeq? }, but they are ${described}.`,
      );
    }
    for (const [value, described] of [['', 'the string ""'], [undefined, 'undefined'], [7, 'number 7']] as const) {
      expect((await rejection(readFileSinkRecords(value as never))).message).toBe(`MCPack: readFileSinkRecords needs dir, the file sink's directory, but it is ${described}.`);
    }
  });
});

// ─── `destination` (21A-03; contracts draft §1.7, A-32) ─────────────────────────

describe('21A-03: EvidenceSink.destination and CheckpointStore.destination (A-32)', () => {
  const store = (destination: unknown) => ({ destination, location: 'remote' as const, append: async () => ({ ok: true as const }), latest: async () => null });
  const sinkWith = (destination: unknown, checkpoints?: unknown) => ({
    name: 'mine',
    destination,
    write: async () => ({ ackedThroughSeq: 0 }),
    close: async () => undefined,
    ...(checkpoints === undefined ? {} : { checkpoints }),
  });
  /** Bad destinations of one length or content: a lone high or low surrogate, a NUL, empty, one byte over 512. */
  const bad: readonly (readonly [unknown, string])[] = [
    [undefined, 'undefined'],
    [7, 'number 7'],
    ['', 'the string ""'],
    ['a'.repeat(513), 'a string of 513 bytes'],
    ['é'.repeat(256) + 'a', 'a string of 513 bytes'],
    ['bucket\ud800', 'a string with a lone surrogate'],
    ['bucket\udc00x', 'a string with a lone surrogate'],
    ['bucket\u0000x', 'a string with a NUL'],
  ];
  const rule = 'must be a string of 1 to 512 UTF-8 bytes, without a lone surrogate or a NUL';

  it('a sink without a valid destination refuses startup with its own message; 512 bytes pass', () => {
    for (const [value] of bad) {
      expect(() => readEvidenceConfig({ sink: sinkWith(value) }, true)).toThrow(`MCPack: config.evidence.sink.destination ${rule}, but it is`);
    }
    expect(readEvidenceConfig({ sink: sinkWith('a'.repeat(512)) }, true)!.sink!.destination).toBe('a'.repeat(512));
    expect(readEvidenceConfig({ sink: sinkWith('é'.repeat(256)) }, true)!.sink!.destination).toBe('é'.repeat(256));
    expect(readEvidenceConfig({ sink: sinkWith('s3://bucket/prefix') }, true)!.sink!.destination).toBe('s3://bucket/prefix');
  });

  it('a store without a valid destination refuses startup with its own message; 512 bytes pass', () => {
    for (const [value] of bad) {
      expect(() => readEvidenceConfig({ sink: sinkWith('s3://x', store(value)) }, true)).toThrow(
        `MCPack: config.evidence.sink.checkpoints.destination ${rule}, but it is`,
      );
    }
    const read = readEvidenceConfig({ sink: sinkWith('s3://x', store('b'.repeat(512))) }, true)!.sink!;
    expect(read.checkpoints!.destination).toBe('b'.repeat(512));
  });

  it('is read once: a getter that answers differently the second time changes nothing', () => {
    let reads = 0;
    let storeReads = 0;
    const checkpoints = store('unused');
    Object.defineProperty(checkpoints, 'destination', { get: () => `store-${(storeReads += 1)}`, enumerable: true });
    const sink = sinkWith('unused', checkpoints);
    Object.defineProperty(sink, 'destination', { get: () => `dest-${(reads += 1)}`, enumerable: true });
    const adapted = readEvidenceConfig({ sink }, true)!.sink!;
    expect([adapted.destination, adapted.destination]).toEqual(['dest-1', 'dest-1']);
    expect([adapted.checkpoints!.destination, adapted.checkpoints!.destination]).toEqual(['store-1', 'store-1']);
    expect([reads, storeReads]).toEqual([1, 1]);
    expect(Object.isFrozen(adapted)).toBe(true);
    expect(Object.isFrozen(adapted.checkpoints)).toBe(true);
  });

  it('fileEvidenceSink names its directory and its checkpoints file, with file:', () => {
    const sink = fileEvidenceSink({ dir: '/var/lib/mcpack/evidence' });
    expect(sink.destination).toBe('file:/var/lib/mcpack/evidence');
    expect(sink.checkpoints!.destination).toBe('file:/var/lib/mcpack/evidence/checkpoints.jsonl');
    expect(readEvidenceConfig({ sink }, true)!.sink!.destination).toBe('file:/var/lib/mcpack/evidence');
  });

  it('fileEvidenceSink refuses a directory too long to name in 512 bytes', () => {
    expect(() => fileEvidenceSink({ dir: '/' + 'd'.repeat(500) })).toThrow("MCPack: fileEvidenceSink's dir is too long");
    expect(fileEvidenceSink({ dir: '/' + 'd'.repeat(480) }).checkpoints!.destination).toHaveLength('file:/'.length + 480 + '/checkpoints.jsonl'.length);
  });
});

describe('21A-03: the evidence member of the fingerprint, as a served deployment builds it (draft §1.7)', () => {
  const plainSink = (name: string, destination: string): EvidenceSink => ({
    name,
    destination,
    write: async (batch) => ({ ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq }),
    close: async () => undefined,
  });

  it('the default sink is the file sink under journal.dir, not declared; a declared fileEvidenceSink over it differs only by declared', async () => {
    const d = await deployment();
    const dir = join(d.journalDir, 'evidence');
    const first = await d.start();
    expect(evidenceFingerprint(first)).toEqual({
      sink: { name: 'file', destination: `file:${dir}`, directory: dir },
      checkpoints: { destination: `file:${join(dir, CHECKPOINTS_FILE)}`, declared: false, location: 'local' },
      d9: { bufferLimitBytes: DEFAULT_BUFFER_LIMIT_BYTES, reserveFreeBytes: 67_108_864 },
      durableWaitTimeoutMs: 2_000,
    });
    first.handle.destroy();
    await first.journal!.close();
    // The same files, declared: another fingerprint, so another copy of this generation refuses.
    await expect(d.start({ evidence: { sink: fileEvidenceSink({ dir }) } })).rejects.toThrow(sameGenerationRefusal(1));
  });

  it('a declared sink is named by its own name and destination; a sink without a store has none; the limits and the wait are the effective ones', async () => {
    const d = await deployment();
    const sink = plainSink('mine', 's3://bucket/prefix');
    const first = await d.start({ evidence: { sink }, io: { bufferLimitBytes: 20_000_000, reserveFreeBytes: 12_345 }, durableWaitTimeoutMs: 500 });
    expect(evidenceFingerprint(first)).toEqual({
      sink: { name: 'mine', destination: 's3://bucket/prefix', directory: null },
      checkpoints: { destination: null, declared: true, location: null },
      d9: { bufferLimitBytes: 20_000_000, reserveFreeBytes: 12_345 },
      durableWaitTimeoutMs: 500,
    });
    first.handle.destroy();
    await first.journal!.close();
    const same = { evidence: { sink }, io: { bufferLimitBytes: 20_000_000, reserveFreeBytes: 12_345 }, durableWaitTimeoutMs: 500 };
    // Each of these alone makes a copy of generation 1 a different configuration.
    const refused = [
      { ...same, evidence: { sink: plainSink('other', 's3://bucket/prefix') } },
      { ...same, evidence: { sink: plainSink('mine', 's3://bucket/other') } },
      { ...same, io: { ...same.io, bufferLimitBytes: 30_000_000 } },
      { ...same, io: { ...same.io, reserveFreeBytes: 54_321 } },
      { ...same, durableWaitTimeoutMs: 100 },
    ];
    for (const over of refused) await expect(d.start(over)).rejects.toThrow(sameGenerationRefusal(1));
    // The same configuration starts again.
    const again = await d.start(same);
    expect(evidenceFingerprint(again)).toEqual(evidenceFingerprint(first));
  });

  it('without a journal there is no evidence member', async () => {
    const assembled = assembleEnforcing({ allowAll: true }, { ...createBuildBackend(tools({ count: 0 })), serverInfo: { name: 'x', version: '1.0.0' } });
    cleanups.push(() => assembled.handle.destroy());
    expect(evidenceFingerprint(assembled)).toBeNull();
  });
});

describe('21A-12b: the reference file sink outside the journal is checked (draft §1.4, A-33; T-J5)', () => {
  const sinkDir = async (name = 'sink'): Promise<string> => join(await tempDir('mcpack-sink-checks-'), name);
  const privateDir = async (): Promise<string> => {
    const dir = await sinkDir();
    mkdirSync(dir, { mode: 0o700 });
    return dir;
  };
  const check = (dir: string): Promise<void> => fileSinkStartupCheck(fileEvidenceSink({ dir }))!();
  const lineOf = (seq: number): string => `${JSON.stringify(fakeRecord(seq))}\n`;
  const fakeCheckpoint = (): Checkpoint => {
    const head = `sha384:${'a'.repeat(96)}` as const;
    return { v: 0, deployment: 'd', seq: 10, head, evidenceSeq: 4, evidenceHead: head, policyHash: head, setting: SETTING, ts: 1, prev: null };
  };

  it('the check is a reference file sink\'s alone, and a missing directory or a private one with private files passes', async () => {
    expect(fileSinkStartupCheck(fakeSink())).toBeUndefined();
    expect(fileSinkStartupCheck(undefined)).toBeUndefined();
    expect(fileSinkStartupCheck('file')).toBeUndefined();
    await expect(check(await sinkDir('not-yet'))).resolves.toBeUndefined();
    const dir = await privateDir();
    await expect(check(dir)).resolves.toBeUndefined();
    writeFileSync(join(dir, evidenceFileName(1)), lineOf(1));
    writeFileSync(join(dir, CHECKPOINTS_FILE), '');
    await expect(check(dir)).resolves.toBeUndefined();
    // Only the newest evidence file is one the sink reads first; an older one is read by nobody.
    writeFileSync(join(dir, evidenceFileName(2)), lineOf(2));
    chmodSync(join(dir, evidenceFileName(1)), 0o644);
    await expect(check(dir)).resolves.toBeUndefined();
  });

  it('refuses a directory that is a link, a file, shared or another user\'s, naming it, in the key file\'s words', async () => {
    const dir = await privateDir();
    const link = `${dir}-link`;
    symlinkSync(dir, link);
    await expect(check(link)).rejects.toThrow(new Error(`MCPack: the evidence file sink's directory ${link} is a symlink; see docs/evidence.md.`));
    const dangling = `${dir}-dangling`;
    symlinkSync(`${dir}-nowhere`, dangling);
    await expect(check(dangling)).rejects.toThrow(new Error(`MCPack: the evidence file sink's directory ${dangling} is a symlink; see docs/evidence.md.`));
    const plain = join(dir, 'plain');
    writeFileSync(plain, 'x');
    await expect(check(plain)).rejects.toThrow(new Error(`MCPack: the evidence file sink's directory ${plain} is not a directory; see docs/evidence.md.`));
    for (const mode of [0o750, 0o705, 0o770, 0o777, 0o755]) {
      chmodSync(dir, mode);
      await expect(check(dir)).rejects.toThrow(
        new Error(`MCPack: the evidence file sink's directory ${dir} is readable or writable by group or others (mode ${mode.toString(8)}); see docs/evidence.md.`),
      );
    }
    chmodSync(dir, 0o700);
    const uid = process.getuid!();
    const spy = vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
    await expect(check(dir)).rejects.toThrow(new Error(`MCPack: the evidence file sink's directory ${dir} is not owned by the user running MCPack; see docs/evidence.md.`));
    spy.mockRestore();
  });

  it('refuses the newest evidence file or checkpoints.jsonl when it is a link, shared or another user\'s', async () => {
    const dir = await privateDir();
    const elsewhere = join(await tempDir('mcpack-sink-elsewhere-'), 'victim');
    writeFileSync(elsewhere, lineOf(1));
    const newest = join(dir, evidenceFileName(1));
    symlinkSync(elsewhere, newest);
    await expect(check(dir)).rejects.toThrow(new Error(`MCPack: the evidence file sink's file ${newest} is a symlink; see docs/evidence.md.`));
    await fsp.rm(newest);
    writeFileSync(newest, lineOf(1));
    chmodSync(newest, 0o644);
    await expect(check(dir)).rejects.toThrow(
      new Error(`MCPack: the evidence file sink's file ${newest} is readable or writable by group or others (mode 644); see docs/evidence.md.`),
    );
    chmodSync(newest, 0o600);
    const checkpoints = join(dir, CHECKPOINTS_FILE);
    symlinkSync(elsewhere, checkpoints);
    await expect(check(dir)).rejects.toThrow(new Error(`MCPack: the evidence file sink's file ${checkpoints} is a symlink; see docs/evidence.md.`));
    await fsp.rm(checkpoints);
    writeFileSync(checkpoints, '');
    chmodSync(checkpoints, 0o620);
    await expect(check(dir)).rejects.toThrow('is readable or writable by group or others (mode 620)');
    chmodSync(checkpoints, 0o600);
    await expect(check(dir)).resolves.toBeUndefined();
    // A directory named like the newest file is not a regular file.
    const folder = await privateDir();
    mkdirSync(join(folder, evidenceFileName(1)), { mode: 0o700 });
    await expect(check(folder)).rejects.toThrow('is not a regular file');
  });

  it('a link found at a later open fails that write and nothing else: nothing reaches the link\'s target, and the next write succeeds', async () => {
    const dir = await privateDir();
    const victim = join(await tempDir('mcpack-sink-victim-'), 'victim');
    writeFileSync(victim, 'untouched\n');
    const sink = fileEvidenceSink({ dir });
    expect(await sink.write([fakeRecord(1)], signal())).toEqual({ ackedThroughSeq: 1 });
    await sink.close();
    // A planted link where the next file would be created (a dangling link to a file that does not exist yet).
    const planted = join(dir, evidenceFileName(2));
    const absent = join(dirname(victim), 'absent');
    symlinkSync(absent, planted);
    await expect(sink.write([fakeRecord(2), fakeRecord(3)], signal())).rejects.toThrow(
      new Error(`MCPack: the evidence file sink's file ${planted} is a symlink; see docs/evidence.md.`),
    );
    expect(existsSync(absent)).toBe(false);
    // The newest file is now the link: the sink refuses to read it too, and still writes nothing through it.
    symlinkSync(victim, join(dir, evidenceFileName(5)));
    await expect(sink.write([fakeRecord(2)], signal())).rejects.toThrow('is a symlink');
    expect(readFileSync(victim, 'utf8')).toBe('untouched\n');
    // Once the plants are gone the sink writes again, from the first file it holds.
    await fsp.rm(planted);
    await fsp.rm(join(dir, evidenceFileName(5)));
    expect(await sink.write([fakeRecord(2)], signal())).toEqual({ ackedThroughSeq: 2 });
    expect(readFileSync(join(dir, evidenceFileName(1)), 'utf8')).toBe(lineOf(1) + lineOf(2));
    // The files it makes are private.
    expect(statSync(join(dir, evidenceFileName(1))).mode & 0o077).toBe(0);
    await sink.close();
  });

  it('a file that gains group access between opens fails the next open, by descriptor; the checkpoint file is held to the same', async () => {
    const dir = await privateDir();
    const sink = fileEvidenceSink({ dir });
    await sink.write([fakeRecord(1)], signal());
    await sink.close();
    chmodSync(join(dir, evidenceFileName(1)), 0o666);
    await expect(sink.write([fakeRecord(2)], signal())).rejects.toThrow('is readable or writable by group or others (mode 666)');
    chmodSync(join(dir, evidenceFileName(1)), 0o600);
    // checkpoints.jsonl: read by `latest`, appended to by `append`.
    const store = sink.checkpoints!;
    const victim = join(await tempDir('mcpack-sink-victim-'), 'victim');
    writeFileSync(victim, 'untouched\n');
    symlinkSync(victim, join(dir, CHECKPOINTS_FILE));
    await expect(store.latest(signal())).rejects.toThrow('is a symlink');
    await expect(store.append(fakeCheckpoint(), signal())).rejects.toThrow('is a symlink');
    expect(readFileSync(victim, 'utf8')).toBe('untouched\n');
    await fsp.rm(join(dir, CHECKPOINTS_FILE));
    writeFileSync(join(dir, CHECKPOINTS_FILE), '');
    chmodSync(join(dir, CHECKPOINTS_FILE), 0o644);
    await expect(store.latest(signal())).rejects.toThrow('is readable or writable by group or others (mode 644)');
  });

  it('a handle that cannot be examined is closed and its error is the write\'s; a link refusal from the open itself is the same refusal', async () => {
    const dir = await privateDir();
    let closed = 0;
    const broken: FileSinkIo = {
      mkdir: (path, options) => fsp.mkdir(path, options),
      readdir: (path) => fsp.readdir(path),
      open: async (path, flags, mode) => {
        const handle = await fsp.open(path, flags, mode);
        return new Proxy(handle, {
          get: (target, key) => {
            if (key === 'stat') return () => Promise.reject(Object.assign(new Error('boom'), { code: 'EIO' }));
            if (key === 'close') return () => (closed++, target.close());
            const value = Reflect.get(target, key) as unknown;
            return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
          },
        });
      },
    };
    const sink = createFileEvidenceSink({ dir }, broken);
    await expect(sink.write([fakeRecord(1)], signal())).rejects.toThrow('boom');
    // The file it had just created: kept open until it is known to be the sink's own to remove (Phase 22), or the sink closes.
    expect([closed, readdirSync(dir)]).toEqual([0, [evidenceFileName(1)]]);
    await sink.close();
    expect(closed).toBe(1);
    // One that is there already is closed at once.
    await expect(createFileEvidenceSink({ dir }, broken).write([fakeRecord(1)], signal())).rejects.toThrow('boom');
    expect(closed).toBe(2);
    const refusing: FileSinkIo = { ...broken, open: () => Promise.reject(Object.assign(new Error('too many links'), { code: 'ELOOP' })) };
    await expect(createFileEvidenceSink({ dir }, refusing).write([fakeRecord(1)], signal())).rejects.toThrow('is a symlink; see docs/evidence.md.');
  });

  it('startup (both modes): a sink directory with group access refuses before the journal serves; a good one starts', async () => {
    for (const watch of [false, true]) {
      const d = await deployment();
      const dir = join(d.root, `evidence-elsewhere-${watch}`);
      mkdirSync(dir, { mode: 0o700 });
      chmodSync(dir, 0o750);
      await expect(d.start({ evidence: { sink: fileEvidenceSink({ dir }) }, watch })).rejects.toThrow(
        `MCPack: the evidence file sink's directory ${dir} is readable or writable by group or others (mode 750); see docs/evidence.md.`,
      );
      chmodSync(dir, 0o700);
      const started = await d.start({ evidence: { sink: fileEvidenceSink({ dir }) }, watch });
      expect(started.mode).toBe(watch ? 'watch' : 'enforce');
    }
  });

  it('startup (both modes): a newest evidence file or checkpoints.jsonl that is a link refuses startup', async () => {
    for (const watch of [false, true]) {
      const d = await deployment();
      const dir = join(d.root, `evidence-links-${watch}`);
      mkdirSync(dir, { mode: 0o700 });
      const victim = join(d.root, 'victim');
      writeFileSync(victim, lineOf(1));
      symlinkSync(victim, join(dir, CHECKPOINTS_FILE));
      await expect(d.start({ evidence: { sink: fileEvidenceSink({ dir }) }, watch })).rejects.toThrow(
        `MCPack: the evidence file sink's file ${join(dir, CHECKPOINTS_FILE)} is a symlink; see docs/evidence.md.`,
      );
      expect(readFileSync(victim, 'utf8')).toBe(lineOf(1));
    }
  });

  it('the default sink under the journal directory needs no startup check of its own', async () => {
    const d = await deployment();
    const started = await d.start();
    expect(started.mode).toBe('enforce');
    expect(statSync(join(d.journalDir, 'evidence')).mode & 0o077).toBe(0);
  });
});

describe('a `..` behind a link: the directory listed is the one the files are opened in (the folded path)', () => {
  /** `<root>/link` leads to `<root>/far/in`, so `<root>/link/../ev` is `<root>/far/ev` as written and `<root>/ev` folded. */
  async function linked(name: string): Promise<{ root: string; written: string; folded: string }> {
    const root = await tempDir();
    mkdirSync(join(root, 'far', 'in'), { recursive: true });
    symlinkSync(join(root, 'far', 'in'), join(root, 'link'));
    return { root, written: `${root}/link/../${name}`, folded: join(root, name) };
  }

  it('the file sink writes, goes on after a restart and is read in one directory', async () => {
    const { root, written, folded } = await linked('ev');
    const record = (evidenceSeq: number) => ({ evidenceSeq, hash: `h${evidenceSeq}`, evidencePrev: `h${evidenceSeq - 1}` }) as unknown as EvidenceRecord;
    await fileEvidenceSink({ dir: written }).write([record(1)], signal());
    await fileEvidenceSink({ dir: written }).write([record(2)], signal());
    expect(sinkRecords(folded).map((r) => r.evidenceSeq)).toEqual([1, 2]);
    expect((await publicApi.readFileSinkRecords(written)).map((r) => (r as EvidenceRecord).evidenceSeq)).toEqual([1, 2]);
    expect(existsSync(join(root, 'far', 'ev'))).toBe(false);
  });

  it('the journal\'s free space is read where the journal is', async () => {
    const d = await deployment();
    const { written, folded } = await linked('journal');
    (d as { journalDir: string }).journalDir = written;
    const freeBytes = vi.fn(async (_dir: string) => 2 ** 40);
    const started = await d.start({ io: { freeBytes } });
    await ping(started);
    await vi.waitFor(() => expect(freeBytes).toHaveBeenCalled(), { timeout: 30_000 });
    expect(freeBytes.mock.calls[0]).toEqual([folded]);
  });
});
