/**
 * Checkpoints (plan 19-13; R-30; ADR-001 §4.4, §4.5, §4.8 check 4; ADR-004
 * decision 7, `Checkpoint`, `CheckpointStore`; D-19-26; 19-FORMAT-DRAFT
 * §6.1, §6.3, §11.1): T-C4 (a), (b), (c), (e), (f) and CK-1 … CK-4, through
 * the published sink API (`config.evidence.sink` with `checkpoints`) and the
 * reference store below, plus the checkpoint module's own edges.
 *
 * The reference store, {@link memoryCheckpointStore}, is test-internal: the
 * board dropped it from the public exports (19-FORMAT-DRAFT §10), since an
 * in-memory store gives no rollback protection.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync as writeFileRaw } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { canonicalise } from '../src/canonical.js';
import {
  ANCHOR_KEY,
  appendVerdict,
  behindCheckpointStore,
  CHECKPOINT_READ_TIMEOUT_MS,
  CheckpointMatcher,
  checkpointAppendFailed,
  checkpointBeforeJournal,
  checkpointDigest,
  checkpointDivergedWhileServing,
  checkpointOtherDeployment,
  checkpointProblem,
  CHECKPOINTS_ENABLED_KEY,
  checkpointStoreFailed,
  checkpointStoreInvalid,
  checkpointStoreKeepsChanging,
  checkpointStoreUnreachable,
  checkpointStoreWentBack,
  checkpointVersionUnknown,
  compareJournalFile,
  createCheckpointer,
  divergenceDescription,
  emptyCheckpointStore,
  enableCheckpointsMismatch,
  evidenceBehindCheckpointStore,
  MAX_STARTUP_CONFLICTS,
  parseCheckpointsFile,
  readEnableCheckpointsAtSeq,
  readAnchorRecord,
  readLatestCheckpoint,
  readStartupAnchor,
  recordAnchor,
  rewrittenAtCheckpoint,
  settingDiffersAtCheckpoint,
  StartupAnchor,
  writeCheckpointConfirmation,
} from '../src/evidence/checkpoint.js';
import type { CheckpointTimer } from '../src/evidence/checkpoint.js';
import * as fsp from 'node:fs/promises';
import { CHECKPOINTS_FILE, createFileEvidenceSink, fileEvidenceSink } from '../src/evidence/file-sink.js';
import type { FileSinkIo } from '../src/evidence/file-sink.js';
import type { Checkpoint, CheckpointStore, EvidenceSink } from '../src/evidence/sink.js';
import type { EvidenceBody, UnchainedRecord } from '../src/journal/chain.js';
import { dutyKey, heartbeatFile } from '../src/journal/duties.js';
import { createFileOps } from '../src/journal/fileops.js';
import type { JournalRecord } from '../src/journal/format.js';
import { inspectJournal } from '../src/journal/recover.js';
import { MCPACK_EXIT, runMcpackCli } from '../src/journal/tool.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { assemble, confirmationNotWrittenLine, ENABLE_CHECKPOINTS_NEEDS_STORE, extendAsDrainHolder, fencedCheckpoints, startAssembled, writeUnwrittenConfirmation } from '../src/serve.js';
import { assembleEnforcing, HEALTHY_IO } from './support/enforce.js';
import type { Assembled, EvidenceIo, JournalIo } from '../src/serve.js';
import type { DeploymentKeysConfig } from '../src/keys/provider.js';
import type { EvidenceRecord, HashSetting } from '../src/state/store.js';
import type { EvidenceConfig, MCPackConfig } from '../src/types.js';
import { callRecord, firstCheckpoint, JournalBuilder, POLICY_HASH, restatement, SETTING, switchCheckpoint, writerRecord } from './support/journal-builder.js';
import { lockTable } from './support/journal-gate.js';

/** 21A-12b: the sink refuses a file with group or other access, so a test's files are private, as the sink's own are. */
const writeFileSync = (path: Parameters<typeof writeFileRaw>[0], data: Parameters<typeof writeFileRaw>[1]): void => writeFileRaw(path, data, { mode: 0o600 });

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function tempDir(prefix = 'mcpack-cp-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const signal = (): AbortSignal => new AbortController().signal;

// ─── The reference store (test-internal; not exported, 19-FORMAT-DRAFT §10) ────

interface ReferenceStore extends CheckpointStore {
  /** Every checkpoint acknowledged, in order. */
  readonly held: Checkpoint[];
  /** `latest` and `append <seq>`, in call order. */
  readonly log: string[];
  /** Runs before an append is judged (another writer moving the store on, a probe). */
  beforeAppend?: (cp: Checkpoint) => void | Promise<void>;
  beforeLatest?: () => void | Promise<void>;
}

/** ADR-004's compare-and-append, in memory: {@link appendVerdict} over the last held checkpoint. */
function memoryCheckpointStore(held: Checkpoint[] = []): ReferenceStore {
  const store: ReferenceStore = {
    location: 'remote',
    destination: 'test:location-110',
    held,
    log: [],
    async latest() {
      store.log.push('latest');
      await store.beforeLatest?.();
      return store.held[store.held.length - 1] ?? null;
    },
    async append(cp) {
      store.log.push(`append ${cp.seq}`);
      await store.beforeAppend?.(cp);
      const verdict = appendVerdict(store.held[store.held.length - 1] ?? null, cp);
      if (verdict === 'conflict') return { ok: false, reason: 'conflict' };
      if (verdict === 'append') store.held.push(cp);
      return { ok: true };
    },
  };
  return store;
}

/** A sink that acknowledges every batch and keeps checkpoints in `store`: only the published `EvidenceSink` API. */
function anchoredSink(store: CheckpointStore): EvidenceSink {
  return {
    name: 'anchored',
    destination: 'test:name-133',
    checkpoints: store,
    write: async (batch) => ({ ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq }),
    close: async () => undefined,
  };
}

/** A sink without checkpoints. */
function plainSink(): EvidenceSink {
  return { name: 'plain', destination: 'test:name-143', write: async (batch) => ({ ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq }), close: async () => undefined };
}

// ─── A served deployment over a journal ────────────────────────────────────────

const DEPLOYMENT = 'cp-test';

const RULEBOOK = { version: 1, tools: { ping: { needsPlan: false } }, planApproverRole: 'approver', planCaps: {} } as Rulebook;

function tools(): BuildToolDefinition[] {
  return [
    {
      name: 'ping',
      description: 'Ping',
      inputSchema: { type: 'object', properties: { n: { type: 'integer', minimum: 0 } } },
      handler: () => 'pong',
    },
  ] as BuildToolDefinition[];
}

const key = (id: string) => ({ id, key: randomBytes(32) });

function deploymentKeys(principal = 'p1'): DeploymentKeysConfig {
  const k = (id: string) => ({ active: key(id) });
  return { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k(principal) };
}

interface Deployment {
  readonly journalDir: string;
  readonly journalPath: string;
  /** `generation`: a copy of another generation (a sink or store changed, so the fingerprint did: 21A-03), default the deployment's. */
  start(over?: { evidence?: EvidenceConfig; io?: EvidenceIo; journal?: JournalIo; generation?: number; watch?: boolean }): Promise<Assembled>;
}

async function deployment(options: { generation?: number; keys?: DeploymentKeysConfig } = {}): Promise<Deployment> {
  const root = await tempDir('mcpack-cp-served-');
  const keys = options.keys ?? deploymentKeys();
  const manifestOf = (generation: number): NonNullable<MCPackConfig['manifest']> => {
    const file = join(root, `manifest-${generation}.json`);
    writeFileSync(
      file,
      JSON.stringify({
        mcpackManifest: 1, deployment: { id: DEPLOYMENT, generation }, evidence: { profile: 'facts' }, hooks: {}, rulebook: RULEBOOK,
        tools: tools().map((tool) => manifestToolEntry(tool, 'local')),
      }),
    );
    return { file, hash: loadManifest(file).hash };
  };
  const journalDir = join(root, 'journal');
  return {
    journalDir,
    journalPath: join(journalDir, 'journal'),
    async start(over = {}) {
      const config: MCPackConfig = {
        roles: { agent: { tools: '*' }, approver: { tools: '*' } },
        defaultRole: 'agent',
        keys,
        manifest: manifestOf(over.generation ?? options.generation ?? 1),
        journal: { dir: journalDir, fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 },
        ...(over.evidence === undefined ? {} : { evidence: over.evidence }),
      };
      const input = {
        ...createBuildBackend(tools()),
        serverInfo: { name: 'cp-test', version: '1.0.0' },
        journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' as const, ...over.journal },
        evidenceIo: { drainDelayMs: 1, drainPollMs: 20, drainIntervalMs: 0, drainBackoffMs: { min: 5, max: 20 }, log: () => undefined, ...over.io },
      };
      // `watch`: the same deployment without `config.enforce` (21A-15: T-J2 and T-J4 (v) to (vii) in both modes).
      const assembled = over.watch === true ? assemble(config, { ...input, enforceIo: HEALTHY_IO }) : assembleEnforcing(config, input);
      const started = await startAssembled(assembled);
      cleanups.push(() => stop(started));
      return started;
    },
  };
}

/** The one-time confirmation, given through `config.evidence` (19-13). */
const confirming = (evidence: EvidenceConfig, seq: number): EvidenceConfig => ({ ...evidence, enableCheckpointsAtSeq: seq }) as EvidenceConfig;

async function stop(started: Assembled): Promise<void> {
  started.handle.destroy();
  await started.journal?.close();
}

const ping = (started: Assembled) => started.gate.callTool(started.stdioPrincipal, 'ping', { n: 0 }, signal());

/** Every evidence record in the open journal. */
async function journalEvidence(started: Assembled): Promise<EvidenceRecord[]> {
  const records = await started.journal!.store()!.readAfter(0, { limit: 1_000_000 });
  return records.filter((r): r is Extract<JournalRecord, { kind: 'evidence' }> => r.kind === 'evidence').map((r) => r.record as unknown as EvidenceRecord);
}

/**
 * Waits until the sink acknowledged every evidence record; resolves with the last one. A call's completed record
 * rides the next flush: with `flush` (the default) it is on disk first, so it is the last one (20-11a: a shutdown's
 * final drain sends it); without, the last is what the first acknowledgement covers (the first checkpoint's).
 */
async function drained(started: Assembled, flush = true): Promise<EvidenceRecord> {
  let last!: EvidenceRecord;
  if (flush) await started.journal!.store()!.flush();
  await vi.waitFor(async () => {
    const all = await journalEvidence(started);
    last = all[all.length - 1]!;
    expect(started.handle.metrics().evidence!.ackedThroughEvidenceSeq).toBe(last.evidenceSeq);
  }, { timeout: 30_000, interval: 10 });
  return last;
}

/** The journal file read whole, read-only: its batches with their header writer and time, and its summary. */
async function readJournal(path: string) {
  const batches: { writer: number; time: number; records: JournalRecord[] }[] = [];
  const report = await inspectJournal(path, createFileOps(), {
    onBatch: ({ header, records }) => {
      batches.push({ writer: header.writer, time: header.time, records: [...records] });
    },
  });
  return { batches, report };
}

/** A journal record back to what the writer seals (its chain fields dropped). */
function unchain(r: JournalRecord): UnchainedRecord {
  switch (r.kind) {
    case 'state':
      return { kind: 'state', key: r.key, value: r.value };
    case 'event': {
      const { seq: _seq, ...event } = r.event as unknown as Record<string, unknown>;
      return { kind: 'event', event };
    }
    case 'writer': {
      const { v: _v, kind: _kind, seq: _seq, prev: _prev, hash: _hash, ...rest } = r;
      return { kind: 'writer', ...rest };
    }
    case 'evidence': {
      const { seq: _seq, prev: _prev, evidenceSeq: _e, evidencePrev: _ep, hash: _hash, ...body } = r.record as unknown as Record<string, unknown>;
      return { kind: 'evidence', record: body as EvidenceBody };
    }
  }
}

/** A consistent rewrite: every record sealed again, batch by batch, with `change` applied; the chains verify. */
function rechain(batches: Awaited<ReturnType<typeof readJournal>>['batches'], change: (r: JournalRecord) => UnchainedRecord | undefined): JournalBuilder {
  const b = new JournalBuilder();
  for (const batch of batches) b.add(batch.records.map((r) => change(r) ?? unchain(r)), { writer: batch.writer, time: batch.time });
  return b;
}

const seqOf = (r: JournalRecord): number => (r.kind === 'evidence' ? r.record.seq : r.seq);
const hashOf = (r: JournalRecord): string => (r.kind === 'evidence' ? r.record.hash : r.hash);

/**
 * Two runs anchored in a reference store: a backup of the journal taken after the first (both copies
 * stopped), then more calls whose checkpoints the store acknowledged.
 */
async function twoRuns(watch = false) {
  const store = memoryCheckpointStore();
  const d = await deployment();
  const evidence = { sink: anchoredSink(store) };
  const first = await d.start({ evidence, watch });
  await ping(first);
  await ping(first);
  const firstLast = await drained(first);
  // Within the interval (5 s) the drain anchors at most once more; the clean shutdown anchors the rest (CK-2).
  await stop(first);
  expect(store.held[store.held.length - 1]!.seq).toBe(firstLast.seq);
  const backup = readFileSync(d.journalPath);
  const second = await d.start({ evidence, watch });
  for (let i = 0; i < 4; i += 1) await ping(second);
  const secondLast = await drained(second);
  await stop(second);
  // A clean shutdown anchors the last acknowledged record (CK-2).
  const latest = store.held[store.held.length - 1]!;
  expect(latest.seq).toBe(secondLast.seq);
  return { store, d, evidence, backup, latest };
}

// ─── T-C4 ──────────────────────────────────────────────────────────────────────

describe('T-C4: rollback and rewrite against the checkpoint store (ADR-001 §4.5, red team RT-02)', () => {
  it('T-C4 (a): a backup restored after later checkpoints were acknowledged is refused, and the journal is left untouched', async () => {
    const { store, d, evidence, backup, latest } = await twoRuns();
    writeFileSync(d.journalPath, backup);
    const { report } = await readJournal(d.journalPath);
    expect(report.headSeq).toBeLessThan(latest.seq);
    const appends = store.log.filter((l) => l.startsWith('append')).length;
    await expect(d.start({ evidence })).rejects.toThrow(behindCheckpointStore(report.headSeq, latest.seq));
    expect(behindCheckpointStore(1200, 1342)).toBe(
      'MCPack: the journal ends at seq 1200, but the checkpoint store\'s latest checkpoint is seq 1342: an acknowledged tail was lost or ' +
        'an older journal was restored. Restore a backup taken after seq 1342. If the loss is accepted instead, start the store\'s history ' +
        'again: give the deployment an empty checkpoint store (for the default file sink, move evidence/checkpoints.jsonl in the journal ' +
        'directory aside) and, for a store you configured, confirm once with config.evidence.enableCheckpointsAtSeq. See docs/evidence.md.',
    );
    expect(readFileSync(d.journalPath).equals(backup)).toBe(true);
    expect(store.log[store.log.length - 1]).toBe('latest');
    expect(store.log.filter((l) => l.startsWith('append'))).toHaveLength(appends);
  });

  it('T-C4 (b): a consistent rewrite from a seq before the latest checkpoint, of the same length, is refused', async () => {
    const { d, evidence, latest } = await twoRuns();
    const { batches, report } = await readJournal(d.journalPath);
    // The first call's authorized record, before the latest checkpoint: one body field changed, every hash after it recomputed.
    const target = batches.flatMap((b) => b.records).find((r) => r.kind === 'evidence' && r.record.phase === 'authorized')!;
    expect(seqOf(target)).toBeLessThan(latest.seq);
    const rewritten = rechain(batches, (r) => {
      if (r !== target) return undefined;
      const body = unchain(r) as Extract<UnchainedRecord, { kind: 'evidence' }>;
      return { kind: 'evidence', record: { ...body.record, ts: (body.record as unknown as { ts: number }).ts + 1 } as EvidenceBody };
    });
    expect(rewritten.chain.headSeq).toBe(report.headSeq);
    writeFileSync(d.journalPath, rewritten.bytes());
    const verified = await readJournal(d.journalPath);
    expect(verified.report.damage).toBeNull();
    const found = hashOf(rewritten.batches.flatMap((b) => b.records).find((r) => seqOf(r) === latest.seq)!);
    expect(found).not.toBe(latest.head);
    await expect(d.start({ evidence })).rejects.toThrow(rewrittenAtCheckpoint('journal', latest.seq, found, latest));
  });

  it('T-C4 (c): the evidence chain cut short with the state records intact is refused', async () => {
    const { d, evidence, latest } = await twoRuns();
    const { batches, report } = await readJournal(d.journalPath);
    // The last two evidence records the latest checkpoint covers, and every one after, become state records:
    // the journal keeps its length (and every state record), its evidence chain ends two short.
    const keep = latest.evidenceSeq - 2;
    const rewritten = rechain(batches, (r) => {
      if (r.kind !== 'evidence' || (r.record as unknown as { evidenceSeq: number }).evidenceSeq <= keep) return undefined;
      return { kind: 'state', key: `pad/${r.record.seq}`, value: 0 };
    });
    expect(rewritten.chain.headSeq).toBe(report.headSeq);
    expect(rewritten.chain.evidenceSeq).toBe(keep);
    writeFileSync(d.journalPath, rewritten.bytes());
    await expect(d.start({ evidence })).rejects.toThrow(evidenceBehindCheckpointStore(keep, latest));
  });

  /** A journal from a copy that wrote a switch announcement and stopped before the store acknowledged it. */
  async function switchJournal() {
    // A principal-key switch (19-FORMAT-DRAFT §4: the cheap one; a content-key switch needs retired content keys, 19-15).
    const NEXT: HashSetting = { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p2' };
    const d = await deployment({ generation: 8, keys: deploymentKeys('p2') });
    mkdirSync(d.journalDir, { mode: 0o700 });
    const b = new JournalBuilder();
    b.add([firstCheckpoint(), writerRecord(1)]);
    b.add([callRecord(SETTING, 'dec_1')]);
    b.add([callRecord(SETTING, 'dec_2')]);
    b.add([switchCheckpoint(NEXT)]);
    b.writeTo(d.journalPath);
    const records = b.batches.flatMap((x) => x.records);
    const at = (seq: number) => records.find((r) => seqOf(r) === seq)! as Extract<JournalRecord, { kind: 'evidence' }>;
    const cp = (seq: number, prev: Checkpoint | null): Checkpoint => {
      const r = at(seq).record as unknown as EvidenceRecord;
      return { v: 0, deployment: DEPLOYMENT, seq, head: r.hash, evidenceSeq: r.evidenceSeq, evidenceHead: r.hash, policyHash: POLICY_HASH, setting: SETTING, ts: 7, prev: prev === null ? null : checkpointDigest(prev) };
    };
    const cp0 = cp(1, null);
    const cp1 = cp(3, cp0);
    return { d, NEXT, cp, cp0, cp1, size: statSync(d.journalPath).size, switchRecord: at(5).record as unknown as EvidenceRecord };
  }

  it('T-C4 (e): an unacknowledged switch announcement is re-sent only after the comparison; a conflicting append makes the copy read again', async () => {
    const { d, NEXT, cp, cp0, cp1, size, switchRecord } = await switchJournal();
    const store = memoryCheckpointStore([cp0, cp1]);
    const sizes: number[] = [];
    store.beforeLatest = () => void sizes.push(statSync(d.journalPath).size);
    // The store moves on before the first append is judged: another writer anchored seq 4 (which this journal holds).
    const cp2 = cp(4, cp1);
    let moved = false;
    store.beforeAppend = () => {
      sizes.push(statSync(d.journalPath).size);
      if (!moved) {
        moved = true;
        store.held.push(cp2);
      }
    };
    const started = await d.start({ evidence: { sink: anchoredSink(store) } });
    // Read, (compare), append and conflict, read again, (compare the whole journal again), append from the new latest.
    expect(store.log.slice(0, 4)).toEqual(['latest', 'append 5', 'latest', 'append 5']);
    // The first read came before this copy wrote anything; the appends after its startup batch.
    expect(sizes[0]).toBe(size);
    expect(sizes[1]).toBeGreaterThan(size);
    const anchoredSwitch = store.held[store.held.length - 1]!;
    expect(store.held.map((c) => c.seq)).toEqual([1, 3, 4, 5]);
    expect(anchoredSwitch).toEqual({
      v: 0, deployment: DEPLOYMENT, seq: 5, head: switchRecord.hash, evidenceSeq: switchRecord.evidenceSeq, evidenceHead: switchRecord.hash,
      policyHash: POLICY_HASH, setting: NEXT, ts: switchRecord.ts, prev: checkpointDigest(cp2),
    });
    expect(started.handle.metrics().evidence).toMatchObject({ checkpoints: 1, checkpointFailures: 0, lastCheckpointSeq: 5 });
  });

  it('T-C4 (e): with a journal diverging from the latest checkpoint, the switch is never sent', async () => {
    const { d, cp0, cp1, size } = await switchJournal();
    const forged = { ...cp1, head: `sha384:${'ab'.repeat(48)}` } as Checkpoint;
    const store = memoryCheckpointStore([cp0, forged]);
    const before = readFileSync(d.journalPath);
    await expect(d.start({ evidence: { sink: anchoredSink(store) } })).rejects.toThrow(rewrittenAtCheckpoint('journal', 3, cp1.head, forged));
    expect(store.log).toEqual(['latest']);
    expect(statSync(d.journalPath).size).toBe(size);
    expect(readFileSync(d.journalPath).equals(before)).toBe(true);
  });

  it('T-C4 (f): a store read that fails is refused; nothing is opened or written', async () => {
    const d = await deployment();
    const store = memoryCheckpointStore();
    store.beforeLatest = () => {
      throw new Error('connection refused');
    };
    await expect(d.start({ evidence: { sink: anchoredSink(store) } })).rejects.toThrow(checkpointStoreFailed(new Error('connection refused')));
    expect(checkpointStoreFailed(new Error('connection refused'))).toBe(
      "MCPack: the checkpoint store's read failed (connection refused); the gate won't start without comparing the journal with it.",
    );
    expect(existsSync(d.journalPath)).toBe(false);
    expect(store.log).toEqual(['latest']);
  });

  it('T-C4 (f): a store read that times out is refused with §11.1\'s text (the timeout through an injected timer)', async () => {
    const d = await deployment();
    const store = memoryCheckpointStore();
    let aborted: AbortSignal | undefined;
    const never: CheckpointStore = { location: 'remote', destination: 'test:location-451', append: store.append, latest: (s) => ((aborted = s), new Promise(() => undefined)) };
    const timers: number[] = [];
    const checkpointTimer: CheckpointTimer = (ms, fire) => {
      timers.push(ms);
      setImmediate(fire);
      return () => undefined;
    };
    await expect(d.start({ evidence: { sink: anchoredSink(never) }, io: { checkpointTimer } })).rejects.toThrow(
      "MCPack: the checkpoint store didn't answer within 10 s; the gate won't start without comparing the journal with it.",
    );
    expect(timers).toEqual([CHECKPOINT_READ_TIMEOUT_MS]);
    expect(aborted?.aborted).toBe(true);
    expect(existsSync(d.journalPath)).toBe(false);
  });
});

describe("the file sink's checkpoints.jsonl and mcpack journal verify --checkpoints", () => {
  async function verify(dir: string): Promise<{ code: number; stdout: string }> {
    let stdout = '';
    const code = await runMcpackCli(['journal', 'verify', dir, '--checkpoints', join(dir, 'evidence', CHECKPOINTS_FILE)], {
      stdout: { write: (t: string) => (stdout += t) },
      stderr: { write: () => true },
    });
    return { code, stdout };
  }

  it('a served deployment\'s local checkpoints verify; after a consistent rewrite, verify and startup both find the divergence', async () => {
    const d = await deployment();
    const first = await d.start();
    await ping(first);
    await drained(first);
    await ping(first);
    await drained(first);
    await stop(first);
    const clean = await verify(d.journalDir);
    expect(clean.code).toBe(MCPACK_EXIT.ok);
    const local = parseCheckpointsFile(readFileSync(join(d.journalDir, 'evidence', CHECKPOINTS_FILE), 'utf8'));
    if ('problem' in local) throw new Error(local.problem);
    expect(local.checkpoints.length).toBeGreaterThanOrEqual(2);
    expect(clean.stdout).toContain(`checkpoints: ${local.checkpoints.length} checkpoints in`);
    expect(clean.stdout).toContain('; the journal matches every one\n');

    // The second checkpoint's record rewritten (its ts), every hash after it recomputed.
    const latest = local.checkpoints[local.checkpoints.length - 1]!;
    const { batches } = await readJournal(d.journalPath);
    const target = batches.flatMap((b) => b.records).find((r) => seqOf(r) === local.checkpoints[1]!.seq)!;
    const rewritten = rechain(batches, (r) => {
      if (r !== target) return undefined;
      const body = unchain(r) as Extract<UnchainedRecord, { kind: 'evidence' }>;
      return { kind: 'evidence', record: { ...body.record, ts: (body.record as unknown as { ts: number }).ts + 1 } as EvidenceBody };
    });
    writeFileSync(d.journalPath, rewritten.bytes());
    const diverged = await verify(d.journalDir);
    expect(diverged.code).toBe(MCPACK_EXIT.invalid);
    expect(diverged.stdout).toContain(`divergence: line 2, the checkpoint at seq ${local.checkpoints[1]!.seq}: the record at seq ${local.checkpoints[1]!.seq} has the hash`);
    const found = hashOf(rewritten.batches.flatMap((b) => b.records).find((r) => seqOf(r) === latest.seq)!);
    await expect(d.start()).rejects.toThrow(rewrittenAtCheckpoint('journal', latest.seq, found, latest));
  });
});

// ─── CK-1 … CK-4 ───────────────────────────────────────────────────────────────

describe('CK-1: startup reads, then compares, then extends', () => {
  it('CK-1: a new deployment: the read before the journal exists, the first checkpoint appended after the startup batch', async () => {
    const d = await deployment();
    const store = memoryCheckpointStore();
    const order: string[] = [];
    store.beforeLatest = () => void order.push(`latest (journal ${existsSync(d.journalPath) ? statSync(d.journalPath).size : 'missing'})`);
    store.beforeAppend = (cp) => void order.push(`append ${cp.seq} (journal ${statSync(d.journalPath).size > 0 ? 'written' : 'empty'})`);
    const started = await d.start({ evidence: { sink: anchoredSink(store) } });
    expect(order.slice(0, 2)).toEqual(['latest (journal missing)', 'append 1 (journal written)']);
    const [first] = await journalEvidence(started);
    expect(store.held[0]).toMatchObject({ seq: 1, evidenceSeq: 1, head: first!.hash, evidenceHead: first!.hash, setting: SETTING, prev: null, deployment: DEPLOYMENT });
    expect(started.handle.metrics().evidence).toMatchObject({ checkpoints: 1, lastCheckpointSeq: 1 });
  });

  it('CK-1: a restart reads and compares; with nothing to re-send it appends nothing; a diverging store stops it before any append', async () => {
    const d = await deployment();
    const store = memoryCheckpointStore();
    const evidence = { sink: anchoredSink(store) };
    await stop(await d.start({ evidence }));
    store.log.length = 0;
    const again = await d.start({ evidence });
    expect(store.log).toEqual(['latest']);
    expect(again.handle.metrics().evidence).toMatchObject({ checkpoints: 0, lastCheckpointSeq: null });
    await stop(again);
    store.log.length = 0;
    // The same checkpoint with another setting: the compare refuses, and nothing is appended.
    const other: HashSetting = { alg: 'sha384', contentKeyId: 'c9', principalKeyId: 'p1' };
    store.held[0] = { ...store.held[0]!, setting: other };
    const before = readFileSync(d.journalPath);
    await expect(d.start({ evidence })).rejects.toThrow(settingDiffersAtCheckpoint(SETTING, store.held[0]));
    expect(store.log).toEqual(['latest']);
    expect(readFileSync(d.journalPath).equals(before)).toBe(true);
  });
});

describe('CK-2: the drain appends at most every interval, and at a clean shutdown', () => {
  it('CK-2: served: one checkpoint after the first acknowledgement, none more within the interval, one at the clean shutdown', async () => {
    const d = await deployment();
    const store = memoryCheckpointStore();
    const started = await d.start({ evidence: { sink: anchoredSink(store), checkpointIntervalMs: 600_000 } });
    await ping(started);
    const first = await drained(started, false);
    await vi.waitFor(() => expect(store.held.map((c) => c.seq)).toEqual([1, first.seq]), { timeout: 30_000, interval: 10 });
    for (let i = 0; i < 5; i += 1) await ping(started);
    const last = await drained(started);
    expect(store.held.map((c) => c.seq)).toEqual([1, first.seq]);
    await stop(started);
    expect(store.held.map((c) => c.seq)).toEqual([1, first.seq, last.seq]);
    expect(store.held[2]).toMatchObject({ evidenceSeq: last.evidenceSeq, head: last.hash, evidenceHead: last.hash, policyHash: last.policyHash, setting: SETTING, prev: checkpointDigest(store.held[1]!) });
  });

  it('served (20-11a, draft §5.1 step 6): the store moving on before the shutdown checkpoint is judged: that one append meets a conflict, and nothing is read again or tried again', async () => {
    const d = await deployment();
    const store = memoryCheckpointStore();
    const started = await d.start({ evidence: { sink: anchoredSink(store), checkpointIntervalMs: 600_000 } });
    await ping(started);
    const first = await drained(started, false);
    await vi.waitFor(() => expect(store.held.map((c) => c.seq)).toEqual([1, first.seq]), { timeout: 30_000, interval: 10 });
    await ping(started);
    await ping(started);
    const last = await drained(started);
    // Another writer anchors a record of this journal between the two before the shutdown checkpoint is judged.
    const between = (await journalEvidence(started)).find((r) => r.seq > first.seq && r.seq < last.seq)!;
    let moved: Checkpoint | undefined;
    store.beforeAppend = () => {
      if (moved !== undefined) return;
      const top = store.held[store.held.length - 1]!;
      moved = { ...top, seq: between.seq, head: between.hash, evidenceSeq: between.evidenceSeq, evidenceHead: between.hash, policyHash: between.policyHash, ts: 1, prev: checkpointDigest(top) };
      store.held.push(moved);
    };
    const before = store.log.length;
    await stop(started);
    expect(store.log.slice(before)).toEqual([`append ${last.seq}`]);
    expect(store.held.map((c) => c.seq)).toEqual([1, first.seq, between.seq]);
    expect(started.handle.metrics().evidence).toMatchObject({ checkpointFailures: 1 });
  });

  /** A clock and timers the test moves by hand. */
  function manualTime() {
    let t = 0;
    const timers: { at: number; fire: () => void; cancelled: boolean }[] = [];
    const timer: CheckpointTimer = (ms, fire) => {
      const entry = { at: t + ms, fire, cancelled: false };
      timers.push(entry);
      return () => void (entry.cancelled = true);
    };
    const advance = async (ms: number) => {
      t += ms;
      for (;;) {
        const due = timers.find((e) => !e.cancelled && e.at <= t);
        if (due === undefined) break;
        due.cancelled = true;
        due.fire();
        await new Promise((resolve) => setImmediate(resolve));
      }
      await new Promise((resolve) => setImmediate(resolve));
    };
    return { now: () => t, timer, advance, pending: () => timers.filter((e) => !e.cancelled).length };
  }

  const L0: Checkpoint = { v: 0, deployment: DEPLOYMENT, seq: 1, head: `sha384:${'01'.repeat(48)}`, evidenceSeq: 1, evidenceHead: `sha384:${'01'.repeat(48)}`, policyHash: POLICY_HASH, setting: SETTING, ts: 0, prev: null };
  const rec = (seq: number, evidenceSeq = seq): EvidenceRecord => ({ seq, evidenceSeq, hash: `sha384:${seq.toString(16).padStart(2, '0').repeat(48)}`, policyHash: POLICY_HASH, ts: seq }) as unknown as EvidenceRecord;

  it('CK-2: at most one append per interval, the newest acknowledged record each time, and the pending one at close', async () => {
    const time = manualTime();
    const store = memoryCheckpointStore([L0]);
    const c = createCheckpointer({ store, deployment: DEPLOYMENT, setting: SETTING, intervalMs: 5_000, timeoutMs: 10_000, latest: L0, gateNow: () => 42, verify: async () => null, now: time.now, timer: time.timer });
    c.acked(rec(2));
    await time.advance(0);
    expect(store.held.map((x) => x.seq)).toEqual([1, 2]);
    await time.advance(10);
    c.acked(rec(3));
    c.acked(rec(4));
    c.acked(rec(3)); // older than the pending one: ignored
    await time.advance(4_980);
    expect(store.held.map((x) => x.seq)).toEqual([1, 2]);
    await time.advance(10);
    expect(store.held.map((x) => x.seq)).toEqual([1, 2, 4]);
    expect(store.held[2]).toEqual({ v: 0, deployment: DEPLOYMENT, seq: 4, head: rec(4).hash, evidenceSeq: 4, evidenceHead: rec(4).hash, policyHash: POLICY_HASH, setting: SETTING, ts: 42, prev: checkpointDigest(store.held[1]!) });
    c.acked(rec(4)); // already anchored
    c.acked(rec(6, 5));
    await time.advance(100);
    expect(store.held).toHaveLength(3);
    await c.close();
    expect(store.held.map((x) => x.seq)).toEqual([1, 2, 4, 6]);
    expect(time.pending()).toBe(0);
    c.acked(rec(7));
    await c.close();
    await time.advance(10_000);
    expect(store.held).toHaveLength(4);
    expect(c.metrics()).toEqual({ checkpoints: 3, checkpointFailures: 0, lastCheckpointSeq: 6 });
  });

  it('CK-2: a failed append is retried after the interval as the same checkpoint; a close with nothing pending appends nothing', async () => {
    const time = manualTime();
    const store = memoryCheckpointStore([L0]);
    let fail = 2;
    const appended: Checkpoint[] = [];
    const flaky: CheckpointStore = {
      location: 'remote',
      destination: 'test:location-651',
      latest: store.latest,
      append: async (cp, s) => {
        appended.push(cp);
        if (fail-- > 0) throw new Error('store down');
        return store.append(cp, s);
      },
    };
    let ts = 100;
    const c = createCheckpointer({ store: flaky, deployment: DEPLOYMENT, setting: SETTING, intervalMs: 1_000, timeoutMs: 10_000, latest: L0, gateNow: () => (ts += 1), verify: async () => null, now: time.now, timer: time.timer });
    expect(c.metrics()).toEqual({ checkpoints: 0, checkpointFailures: 0, lastCheckpointSeq: null });
    c.acked(rec(2));
    await time.advance(0);
    await time.advance(1_000);
    await time.advance(1_000);
    expect(appended).toHaveLength(3);
    expect(appended[1]).toBe(appended[0]);
    expect(appended[2]).toBe(appended[0]);
    expect(c.metrics()).toEqual({ checkpoints: 1, checkpointFailures: 2, lastCheckpointSeq: 2 });
    await c.close();
    expect(appended).toHaveLength(3);
  });

  it('a conflict: the store read again and the journal compared; a match is adopted, a divergence stops appending and is logged once', async () => {
    const time = manualTime();
    const store = memoryCheckpointStore([L0]);
    const other = { ...L0, seq: 3, evidenceSeq: 3, head: rec(3).hash, evidenceHead: rec(3).hash, prev: checkpointDigest(L0) };
    store.beforeAppend = (cp) => {
      if (cp.seq === 2 && store.held.length === 1) store.held.push(other);
    };
    const verified: number[] = [];
    const lines: string[] = [];
    let diverge = false;
    const c = createCheckpointer({
      store, deployment: DEPLOYMENT, setting: SETTING, intervalMs: 1_000, timeoutMs: 10_000, latest: L0, gateNow: () => 9,
      verify: async (cp) => {
        verified.push(cp.seq);
        return diverge ? { kind: 'head', index: 0, checkpoint: cp, found: 'x', message: 'MCPack: the journal was rewritten.' } : null;
      },
      log: (line) => lines.push(line), now: time.now, timer: time.timer,
    });
    // The store moved on to seq 3, which covers this candidate (seq 2): adopted, nothing more appended.
    c.acked(rec(2));
    await time.advance(0);
    expect(verified).toEqual([3]);
    expect(store.held.map((x) => x.seq)).toEqual([1, 3]);
    expect(c.metrics()).toMatchObject({ checkpoints: 0, checkpointFailures: 1 });
    // A newer candidate extends the adopted latest.
    c.acked(rec(5));
    await time.advance(1_000);
    expect(store.held.map((x) => x.seq)).toEqual([1, 3, 5]);
    expect(store.held[2]!.prev).toBe(checkpointDigest(other));
    // Another conflict whose latest this journal doesn't match: logged, and no more appends.
    diverge = true;
    store.beforeAppend = (cp) => {
      if (cp.seq === 7) store.held.push({ ...store.held[2]!, seq: 6, ts: 1, prev: checkpointDigest(store.held[2]!) });
    };
    c.acked(rec(7));
    await time.advance(1_000);
    expect(lines).toEqual([checkpointDivergedWhileServing('MCPack: the journal was rewritten.')]);
    expect(lines[0]).toBe('MCPack: the checkpoint store moved on: the journal was rewritten. This copy appends no more checkpoints; the next start refuses.');
    c.acked(rec(8));
    await time.advance(10_000);
    await c.close();
    expect(store.held.map((x) => x.seq)).toEqual([1, 3, 5, 6]);
  });

  it('a conflict whose read fails waits for the next interval; a store that lost its history stops appending', async () => {
    const time = manualTime();
    const store = memoryCheckpointStore([L0]);
    let reads = 0;
    store.beforeLatest = () => {
      reads += 1;
      if (reads === 1) throw new Error('read failed');
    };
    store.beforeAppend = () => void store.held.splice(0);
    const lines: string[] = [];
    const c = createCheckpointer({ store, deployment: DEPLOYMENT, setting: SETTING, intervalMs: 1_000, timeoutMs: 10_000, latest: L0, gateNow: () => 9, verify: async () => null, log: (l) => lines.push(l), now: time.now, timer: time.timer });
    c.acked(rec(2));
    await time.advance(0);
    expect(lines).toEqual([]);
    await time.advance(1_000);
    expect(lines).toEqual([checkpointDivergedWhileServing(checkpointStoreWentBack(1, 0))]);
    expect(c.metrics().checkpointFailures).toBe(2);
  });

  it('20-11a (draft §5.1 step 6): close makes at most one attempt; a conflict is neither read again nor tried again', async () => {
    const time = manualTime();
    const store = memoryCheckpointStore([L0]);
    // Another writer moves the store on first: this copy's append is a conflict.
    store.beforeAppend = (cp) => {
      if (cp.seq === 2) store.held.push({ ...L0, seq: 3, evidenceSeq: 3, head: rec(3).hash, evidenceHead: rec(3).hash, prev: checkpointDigest(L0) });
    };
    const c = createCheckpointer({ store, deployment: DEPLOYMENT, setting: SETTING, intervalMs: 600_000, timeoutMs: 10_000, latest: L0, gateNow: () => 9, verify: async () => null, now: time.now, timer: time.timer });
    c.acked(rec(2));
    const closing = c.close({ deadline: time.now() + 5_000 });
    expect(c.close()).toBe(closing);
    await closing;
    expect(store.log).toEqual(['append 2']);
    expect(c.metrics()).toEqual({ checkpoints: 0, checkpointFailures: 1, lastCheckpointSeq: null });
    expect(time.pending()).toBe(0);
  });

  it('20-11a: close waits for an append in flight until the deadline, aborts it then, and tries nothing after', async () => {
    const time = manualTime();
    const signals: AbortSignal[] = [];
    const store: CheckpointStore = {
      location: 'remote',
      destination: 'test:location-758',
      latest: async () => L0,
      // Never answers, and ignores its signal.
      append: (_cp, s) => {
        signals.push(s);
        return new Promise(() => undefined);
      },
    };
    const c = createCheckpointer({ store, deployment: DEPLOYMENT, setting: SETTING, intervalMs: 600_000, timeoutMs: 10_000, latest: L0, gateNow: () => 9, verify: async () => null, now: time.now, timer: time.timer });
    c.acked(rec(2));
    await time.advance(0);
    expect(signals).toHaveLength(1);
    c.acked(rec(3));
    let closed = false;
    const closing = c.close({ deadline: time.now() + 500 }).then(() => (closed = true));
    await time.advance(499);
    expect(closed).toBe(false);
    await time.advance(1);
    await closing;
    await time.advance(0);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true);
    expect(c.metrics()).toEqual({ checkpoints: 0, checkpointFailures: 1, lastCheckpointSeq: null });
  });

  it('20-11a: the attempt\'s timeout is the time left before the deadline, and none is made without time left', async () => {
    const time = manualTime();
    const signals: AbortSignal[] = [];
    const store: CheckpointStore = {
      location: 'remote',
      destination: 'test:location-787',
      latest: async () => L0,
      append: (_cp, s) => {
        signals.push(s);
        return new Promise(() => undefined);
      },
    };
    const make = () => createCheckpointer({ store, deployment: DEPLOYMENT, setting: SETTING, intervalMs: 600_000, timeoutMs: 10_000, latest: L0, gateNow: () => 9, verify: async () => null, now: time.now, timer: time.timer });
    const c = make();
    c.acked(rec(2));
    let closed = false;
    const closing = c.close({ deadline: time.now() + 300 }).then(() => (closed = true));
    await time.advance(0);
    expect(signals).toHaveLength(1);
    await time.advance(299);
    expect(closed).toBe(false);
    await time.advance(1);
    await closing;
    expect(signals[0]!.aborted).toBe(true);
    expect(c.metrics().checkpointFailures).toBe(1);
    // D = 0: no time left, no attempt.
    const none = make();
    none.acked(rec(2));
    await none.close({ deadline: time.now() });
    expect(signals).toHaveLength(1);
    expect(none.metrics()).toEqual({ checkpoints: 0, checkpointFailures: 0, lastCheckpointSeq: null });
    expect(time.pending()).toBe(0);
  });

  it('the default operator log is console.error, and the default timer is unref\'d setTimeout', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const store = memoryCheckpointStore([L0]);
    store.beforeAppend = () => void store.held.splice(0);
    const c = createCheckpointer({ store, deployment: DEPLOYMENT, setting: SETTING, intervalMs: 1_000, timeoutMs: 10_000, latest: L0, gateNow: () => 9, verify: async () => null });
    c.acked(rec(2));
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    await c.close();
  });

  /** The file sink of `dir`; while `disk.failing`, each flush of its checkpoint file fails. */
  const failingCheckpoints = (dir: string): { readonly sink: EvidenceSink; readonly disk: { failing: boolean } } => {
    const disk = { failing: false };
    const io: FileSinkIo = {
      mkdir: (path, options) => fsp.mkdir(path, options),
      readdir: (path) => fsp.readdir(path),
      open: async (path, flags, mode) => {
        const handle = await fsp.open(path, flags, mode);
        const sync = async (): Promise<void> => {
          if (disk.failing) throw new Error('EIO: i/o error, fsync');
          await handle.sync();
        };
        return path.endsWith(CHECKPOINTS_FILE) ? new Proxy(handle, { get: (target, name) => (name === 'sync' ? sync : Reflect.get(target, name, target)) }) : handle;
      },
    };
    return { sink: createFileEvidenceSink({ dir }, io), disk };
  };

  it('a flush of checkpoints.jsonl that failed: this copy adds none until it is restarted, one line on stderr says so, and evidence goes on', async () => {
    const d = await deployment();
    const dir = join(d.journalDir, '..', 'evidence');
    const { sink, disk } = failingCheckpoints(dir);
    const logs: string[] = [];
    const started = await d.start({ evidence: { sink, checkpointIntervalMs: 1000 }, io: { log: (line) => logs.push(line) } });
    const file = join(dir, CHECKPOINTS_FILE);
    const metrics = () => started.handle.metrics().evidence!;
    disk.failing = true;
    await ping(started);
    await vi.waitFor(() => expect(metrics().checkpointFailures).toBe(1), { timeout: 30_000, interval: 10 });
    // The disk is well again, and the next append comes: it is refused all the same.
    disk.failing = false;
    const left = readFileSync(file, 'utf8');
    await ping(started);
    await drained(started);
    await vi.waitFor(() => expect(metrics().checkpointFailures).toBeGreaterThanOrEqual(3), { timeout: 30_000, interval: 10 });
    expect(readFileSync(file, 'utf8')).toBe(left);
    const said = logs.filter((line) => line.includes('checkpoint'));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(`MCPack: warning: a flush of the checkpoint file ${file} failed (EIO: i/o error, fsync), so its last lines may not be on disk. This copy adds no more checkpoints until it is restarted: unless another copy adds them, new records have none.`);
    await stop(started);
    // A new process goes on from the line that is there.
    const { checkpoints } = parseCheckpointsFile(left) as { checkpoints: readonly Checkpoint[] };
    const again = await d.start({ evidence: { sink: fileEvidenceSink({ dir }), checkpointIntervalMs: 1000 } });
    expect(metrics().lastCheckpointSeq).toBeLessThan(checkpoints.at(-1)!.seq);
    await ping(again);
    await vi.waitFor(() => {
      const after = parseCheckpointsFile(readFileSync(file, 'utf8')) as { checkpoints: readonly Checkpoint[] };
      expect(after.checkpoints.length).toBeGreaterThan(checkpoints.length);
    }, { timeout: 30_000, interval: 10 });
    await stop(again);
  }, 60_000);

  it("a copy whose flush of checkpoints.jsonl failed runs on past journal.kept's deadline: the alarm_gap follows the file's last line, and the next start goes on", async () => {
    const d = await deployment();
    const { sink, disk } = failingCheckpoints(join(d.journalDir, '..', 'evidence'));
    let ahead = 0;
    const evidence = { sink, checkpointIntervalMs: 1000 };
    const journal = { wall: () => Date.now() + ahead, compactionTimers: false };
    const started = await d.start({ evidence, journal });
    const metrics = () => started.handle.metrics();
    disk.failing = true;
    await ping(started);
    await vi.waitFor(() => expect(metrics().evidence!.checkpointFailures).toBeGreaterThan(0), { timeout: 30_000, interval: 10 });
    disk.failing = false;
    const last = (await sink.checkpoints!.latest(signal()).catch(() => null))?.seq;
    await ping(started);
    await drained(started);
    const store = started.journal!.store()!;
    const anchoredSeq = metrics().evidence!.lastCheckpointSeq;
    expect(await store.compact({ eventsFloor: Number.MAX_SAFE_INTEGER, checkpoints: true, anchoredSeq, fence: {} })).toMatchObject({ done: true });
    await vi.waitFor(() => expect(metrics().duties!.compaction.held).toBe(true), { timeout: 30_000, interval: 10 });
    await drained(started);
    const kept = join(d.journalDir, 'journal.kept');
    expect(existsSync(kept)).toBe(true);
    ahead = 25 * 3_600_000;
    await vi.waitFor(async () => {
      await started.journal!.compaction()!.tick();
      expect(existsSync(kept)).toBe(false);
    }, { timeout: 30_000, interval: 10 });
    await stop(started);
    const again = await d.start({ evidence: { ...evidence, sink: fileEvidenceSink({ dir: join(d.journalDir, '..', 'evidence') }) }, journal });
    expect(last).toBeGreaterThan(anchoredSeq!);
    const gaps = (await journalEvidence(again)).filter((record) => record.phase === 'alarm_gap');
    expect(gaps).toMatchObject([{ unverifiable: { fromSeq: last! + 1 } }]);
    await stop(again);
  }, 60_000);
});

describe('CK-3: an empty declared store with a non-empty journal is refused until the one-time confirmation', () => {
  it('CK-3: refused; a confirmation naming another seq is refused; the right one starts, records mcpack/checkpoints-enabled, and anchors the journal', async () => {
    const d = await deployment();
    const plain = await d.start({ evidence: { sink: plainSink() } });
    await ping(plain);
    await drained(plain);
    await stop(plain);
    const head = (await readJournal(d.journalPath)).report.headSeq;
    const store = memoryCheckpointStore();
    const sink = anchoredSink(store);
    // The sink changed, so the fingerprint did: generation 2 (21A-03).
    await expect(d.start({ generation: 2, evidence: { sink } })).rejects.toThrow(emptyCheckpointStore(DEPLOYMENT, head));
    expect(emptyCheckpointStore('payments', 1342)).toBe(
      'MCPack: the checkpoint store has no checkpoint for the deployment "payments", but the journal already holds records up to seq 1342: ' +
        'the store was reset, or it names another deployment. If checkpoints are being enabled for this existing journal, confirm it once ' +
        'with config.evidence.enableCheckpointsAtSeq = 1342, start, then remove it.',
    );
    await expect(d.start({ generation: 2, evidence: confirming({ sink }, head - 1) })).rejects.toThrow(enableCheckpointsMismatch(head - 1, head));
    expect(store.log).toEqual(['latest', 'latest']);
    expect((await readJournal(d.journalPath)).report.headSeq).toBe(head);

    const confirmed = await d.start({ generation: 2, evidence: confirming({ sink }, head) });
    const enabled = await confirmed.journal!.store()!.get<Record<string, unknown>>(CHECKPOINTS_ENABLED_KEY);
    const evidenceHead = (await journalEvidence(confirmed)).filter((r) => r.seq <= head).pop()!;
    expect(enabled?.value).toEqual({ v: 0, seq: head, evidenceSeq: evidenceHead.evidenceSeq, ts: expect.any(Number) });
    const [first] = await journalEvidence(confirmed);
    expect(store.held[0]).toMatchObject({ seq: 1, head: first!.hash, prev: null });
    await stop(confirmed);

    // The confirmation left in the configuration: the store is no longer empty, so it does nothing.
    await stop(await d.start({ generation: 2, evidence: confirming({ sink }, head) }));
    // Another empty store later: the confirmation names the old last seq, so it confirms nothing.
    const now = (await readJournal(d.journalPath)).report.headSeq;
    await expect(d.start({ generation: 2, evidence: confirming({ sink: anchoredSink(memoryCheckpointStore()) }, head) })).rejects.toThrow(enableCheckpointsMismatch(head, now));
  });

  it("CK-3: the default file sink's local store (not declared) starts anchoring an existing journal without confirmation", async () => {
    const d = await deployment();
    const plain = await d.start({ evidence: { sink: plainSink() } });
    await ping(plain);
    await stop(plain);
    // The default sink after a plain one: another configuration, so generation 2 (21A-03).
    const started = await d.start({ generation: 2 });
    const [first] = await journalEvidence(started);
    const lines = readFileSync(join(d.journalDir, 'evidence', CHECKPOINTS_FILE), 'utf8').split('\n');
    expect(JSON.parse(lines[0]!)).toMatchObject({ seq: 1, head: first!.hash, prev: null, deployment: DEPLOYMENT });
    expect(await started.journal!.store()!.get(CHECKPOINTS_ENABLED_KEY)).toBeUndefined();
  });

  it('CK-3: the confirmation is refused with a sink that keeps no checkpoints, and when it is not a seq', async () => {
    const d = await deployment();
    await expect(d.start({ evidence: confirming({ sink: plainSink() }, 3) })).rejects.toThrow(ENABLE_CHECKPOINTS_NEEDS_STORE);
    await expect(d.start({ evidence: confirming({}, 0) })).rejects.toThrow(
      "MCPack: config.evidence.enableCheckpointsAtSeq must be the journal's last seq, a whole number from 1, but it is number 0.",
    );
    expect(readEnableCheckpointsAtSeq(undefined)).toBeUndefined();
    expect(readEnableCheckpointsAtSeq(7)).toBe(7);
    expect(() => readEnableCheckpointsAtSeq('7')).toThrow('enableCheckpointsAtSeq');
  });
});

// ─── 21A-15: T-J2 and T-J4 (v) to (vii) in both modes ─────────────────────────

describe.each([[false], [true]])('T-J2, T-J4 (v) and (vii) with a declared remote store: refused in both modes (watch: %s)', (watch) => {
  it('T-J2: a journal restored from before the store\'s latest checkpoint is refused, and left untouched', async () => {
    const { d, evidence, backup, latest } = await twoRuns(watch);
    writeFileSync(d.journalPath, backup);
    const { report } = await readJournal(d.journalPath);
    await expect(d.start({ evidence, watch })).rejects.toThrow(behindCheckpointStore(report.headSeq, latest.seq));
    expect(readFileSync(d.journalPath).equals(backup)).toBe(true);
  });

  it('T-J4 (v): a declared store that fails the read refuses startup, and nothing is created', async () => {
    const d = await deployment();
    const down: CheckpointStore = { location: 'remote', destination: 'test:location-down', append: async () => ({ ok: true }), latest: async () => Promise.reject(new Error('store down')) };
    await expect(d.start({ evidence: { sink: anchoredSink(down) }, watch })).rejects.toThrow('store down');
    expect(existsSync(d.journalPath)).toBe(false);
  });

  it('T-J4 (vii): an empty store over a journal with records is refused until enableCheckpointsAtSeq, then starts', async () => {
    const d = await deployment();
    const plain = await d.start({ evidence: { sink: plainSink() }, watch });
    await ping(plain);
    await drained(plain);
    await stop(plain);
    const head = (await readJournal(d.journalPath)).report.headSeq;
    const sink = anchoredSink(memoryCheckpointStore());
    await expect(d.start({ generation: 2, evidence: { sink }, watch })).rejects.toThrow(emptyCheckpointStore(DEPLOYMENT, head));
    await expect(d.start({ generation: 2, evidence: confirming({ sink }, head - 1), watch })).rejects.toThrow(enableCheckpointsMismatch(head - 1, head));
    await stop(await d.start({ generation: 2, evidence: confirming({ sink }, head), watch }));
  });
});

// ─── 20-04: the deployment's last known anchor (carry 21) ────────────────────

describe('20-04: the last known anchor (mcpack/anchor)', () => {
  const L0: Checkpoint = { v: 0, deployment: DEPLOYMENT, seq: 1, head: `sha384:${'01'.repeat(48)}`, evidenceSeq: 1, evidenceHead: `sha384:${'01'.repeat(48)}`, policyHash: POLICY_HASH, setting: SETTING, ts: 0, prev: null };
  const rec = (seq: number): EvidenceRecord => ({ seq, evidenceSeq: seq, hash: `sha384:${seq.toString(16).padStart(2, '0').repeat(48)}`, policyHash: POLICY_HASH, ts: seq }) as unknown as EvidenceRecord;

  /**
   * A journal's get and commit over one key, as the file store answers them: the first `winners.length` commits each
   * lose a race to another copy, which records the seq `winners` names.
   */
  function journal(winners: readonly number[] = []) {
    let held: { version: number; value: unknown } | undefined;
    const log: string[] = [];
    const losing = [...winners];
    return {
      log,
      value: () => held?.value,
      get: async (key: string, opts?: { readonly fresh?: boolean }) => {
        log.push(`get ${key}${opts?.fresh === true ? ' fresh' : ''}`);
        return held;
      },
      commit: async (batch: { readonly expect?: Readonly<Record<string, number>>; readonly put: Readonly<Record<string, unknown>> }, opts?: { readonly durable?: boolean }) => {
        log.push(`commit ${JSON.stringify(batch.put[ANCHOR_KEY])}${opts?.durable === false ? ' queued' : ''}`);
        const winner = losing.shift();
        if (winner !== undefined) {
          held = { version: (held?.version ?? 0) + 1, value: { v: 0, seq: winner } };
          return { ok: false as const, conflict: `version:${ANCHOR_KEY}` };
        }
        if ((batch.expect?.[ANCHOR_KEY] ?? -1) !== (held?.version ?? 0)) return { ok: false as const, conflict: `version:${ANCHOR_KEY}` };
        held = { version: (held?.version ?? 0) + 1, value: batch.put[ANCHOR_KEY] };
        return { ok: true as const };
      },
    };
  }

  it('readAnchorRecord: the seq of { v: 0, seq }, null for anything else', () => {
    expect(readAnchorRecord({ v: 0, seq: 0 })).toBe(0);
    expect(readAnchorRecord({ v: 0, seq: 12 })).toBe(12);
    for (const bad of [undefined, null, 'x', [], {}, { v: 1, seq: 3 }, { v: 0, seq: -1 }, { v: 0, seq: 1.5 }, { v: 0, seq: '3' }]) expect(readAnchorRecord(bad)).toBeNull();
  });

  it('recordAnchor: a compare-and-set that rides the next flush, never back, tried afresh after a conflict at most three times, never throwing', async () => {
    const j = journal();
    await recordAnchor(j, 7);
    expect(j.value()).toEqual({ v: 0, seq: 7 });
    await recordAnchor(j, 7);
    await recordAnchor(j, 5);
    expect(j.value()).toEqual({ v: 0, seq: 7 });
    expect(j.log).toEqual([`get ${ANCHOR_KEY}`, 'commit {"v":0,"seq":7} queued', `get ${ANCHOR_KEY}`, `get ${ANCHOR_KEY}`]);
    // Another copy recorded an older one meanwhile: read again (fresh), and recorded.
    const raced = journal([4]);
    await recordAnchor(raced, 9);
    expect(raced.value()).toEqual({ v: 0, seq: 9 });
    expect(raced.log).toEqual([`get ${ANCHOR_KEY}`, 'commit {"v":0,"seq":9} queued', `get ${ANCHOR_KEY} fresh`, 'commit {"v":0,"seq":9} queued']);
    // …or a later one: left as it is.
    const passed = journal([50]);
    await recordAnchor(passed, 40);
    expect(passed.value()).toEqual({ v: 0, seq: 50 });
    expect(passed.log.filter((l) => l.startsWith('commit'))).toHaveLength(1);
    // Three lost races: given up, the record as the last winner left it.
    const busy = journal([1, 2, 3]);
    await recordAnchor(busy, 9);
    expect(busy.log.filter((l) => l.startsWith('commit'))).toHaveLength(3);
    expect(busy.value()).toEqual({ v: 0, seq: 3 });
    // A journal that throws (closed, failed): nothing recorded, nothing thrown.
    await expect(recordAnchor({ get: async () => Promise.reject(new Error('closed')), commit: async () => ({ ok: true }) }, 3)).resolves.toBeUndefined();
  });

  it("the drain's checkpointer tells the journal each checkpoint the store holds, appended or adopted after a conflict; a throw there is ignored", async () => {
    const store = memoryCheckpointStore([L0]);
    const told: number[] = [];
    let fail = true;
    const c = createCheckpointer({
      store, deployment: DEPLOYMENT, setting: SETTING, intervalMs: 0, timeoutMs: 10_000, latest: L0, gateNow: () => 9, verify: async () => null,
      onAnchored: (cp) => {
        told.push(cp.seq);
        if (fail) throw new Error('journal closed');
      },
    });
    c.acked(rec(2));
    await vi.waitFor(() => expect(store.held.map((x) => x.seq)).toEqual([1, 2]));
    expect(told).toEqual([2]);
    fail = false;
    // Another writer moved the store on to 5: adopted, and told.
    const other = { ...L0, seq: 5, evidenceSeq: 5, head: rec(5).hash, evidenceHead: rec(5).hash, prev: checkpointDigest(store.held[1]!) };
    store.beforeAppend = (cp) => {
      if (cp.seq === 4) store.held.push(other);
    };
    c.acked(rec(4));
    await vi.waitFor(() => expect(told).toEqual([2, 5]));
    await c.close();
    expect(c.metrics()).toMatchObject({ checkpoints: 1, checkpointFailures: 1 });
  });

  it('served: startup\'s anchor and every checkpoint the drain appends become the last known anchor, the shutdown\'s too; a confirmation for a new, empty store clears what the old one held', async () => {
    const d = await deployment();
    const store = memoryCheckpointStore();
    const started = await d.start({ evidence: { sink: anchoredSink(store), checkpointIntervalMs: 600_000 } });
    const anchorOf = async (a: Assembled) => readAnchorRecord((await a.journal!.store()!.get(ANCHOR_KEY))?.value);
    expect(await anchorOf(started)).toBe(1);
    await ping(started);
    const first = await drained(started, false);
    await vi.waitFor(async () => expect(await anchorOf(started)).toBe(first.seq), { timeout: 30_000, interval: 10 });
    await ping(started);
    const last = await drained(started);
    await stop(started);
    expect(store.held.at(-1)!.seq).toBe(last.seq);
    const again = await d.start({ evidence: { sink: anchoredSink(store), checkpointIntervalMs: 600_000 } });
    expect(await anchorOf(again)).toBe(last.seq);
    await stop(again);
    // The store replaced by an empty one, confirmed once: the anchor names the new store's latest, not the old one's.
    const head = (await readJournal(d.journalPath)).report.headSeq;
    const fresh = memoryCheckpointStore();
    const confirmed = await d.start({ evidence: confirming({ sink: anchoredSink(fresh), checkpointIntervalMs: 600_000 }, head) });
    expect(fresh.held.at(-1)!.seq).toBeLessThan(last.seq);
    expect(await anchorOf(confirmed)).toBe(fresh.held.at(-1)!.seq);
    await stop(confirmed);
  });
});

// ─── 20-04: the confirmation a copy writes without startup's extend (carry 11) ───

describe("20-04: the one-time confirmation in a copy that skipped startup's extend (carry 11)", () => {
  it('two copies: the second verifies the confirmation but skips the extend (the first holds the drain duty), writes the record once it takes that duty over, and never again', async () => {
    const d = await deployment();
    const table = lockTable();
    // In-process copies on one lock table; their duties are ticked by the test.
    const io = (): JournalIo => ({ locks: table.provider(), exit: () => undefined, duties: { timers: false } });
    const store = memoryCheckpointStore();
    const evidence = { sink: anchoredSink(store), checkpointIntervalMs: 600_000 } as EvidenceConfig;
    const a = await d.start({ evidence, journal: io() });
    expect(a.handle.metrics().duties?.drain.held).toBe(true);
    await drained(a);
    // Whatever A queued reaches the disk, so the journal's last seq is the one B's confirmation must name.
    expect(await a.journal!.store()!.commit({ put: { 'test/flushed': 1 } })).toEqual({ ok: true });
    // The store is replaced by an empty one while A serves; the operator confirms it for B.
    store.held.splice(0);
    const head = (await readJournal(d.journalPath)).report.headSeq;
    const b = await d.start({ evidence: confirming(evidence, head), journal: io() });
    expect(b.handle.metrics().duties?.drain.held).toBe(false);
    const confirmations = async (): Promise<unknown[]> =>
      (await readJournal(d.journalPath)).batches.flatMap((batch) => batch.records.flatMap((r) => (r.kind === 'state' && r.key === CHECKPOINTS_ENABLED_KEY ? [r.value] : [])));
    // B skipped the extend: nothing anchored, nothing written yet.
    expect(store.held).toEqual([]);
    expect(await confirmations()).toEqual([]);
    // A stops; B takes the drain duty over and writes the confirmation it verified.
    await stop(a);
    await b.journal!.duties()!.tick();
    expect(b.handle.metrics().duties?.drain.held).toBe(true);
    const evidenceHead = (await journalEvidence(b)).filter((r) => r.seq <= head).pop()!;
    await vi.waitFor(async () => expect(await confirmations()).toEqual([{ v: 0, seq: head, evidenceSeq: evidenceHead.evidenceSeq, ts: expect.any(Number) }]), { timeout: 30_000, interval: 10 });
    // Once: more ticks while it holds the duty, its drain anchoring the journal, and a restart with the confirmation
    // left in the configuration (the store is no longer empty) write nothing more.
    await b.journal!.duties()!.tick();
    await ping(b);
    await drained(b);
    await vi.waitFor(() => expect(store.held.length).toBeGreaterThan(0), { timeout: 30_000, interval: 10 });
    await stop(b);
    const c = await d.start({ evidence: confirming(evidence, head), journal: io() });
    expect(c.handle.metrics().duties?.drain.held).toBe(true);
    await stop(c);
    expect(await confirmations()).toHaveLength(1);
  }, 60_000);

  it("a confirmation commit refused on a stale fence: the duty renews the fence and keeps the duty, and the drain's next send cycle writes the record, without a takeover; the line is logged once for the claim", async () => {
    const d = await deployment();
    const table = lockTable();
    const io = (): JournalIo => ({ locks: table.provider(), exit: () => undefined, duties: { timers: false } });
    const store = memoryCheckpointStore();
    const evidence = { sink: anchoredSink(store), checkpointIntervalMs: 600_000 } as EvidenceConfig;
    const a = await d.start({ evidence, journal: io() });
    await drained(a);
    expect(await a.journal!.store()!.commit({ put: { 'test/flushed': 1 } })).toEqual({ ok: true });
    store.held.splice(0);
    const head = (await readJournal(d.journalPath)).report.headSeq;
    const lines: string[] = [];
    const b = await d.start({ evidence: confirming(evidence, head), journal: io(), io: { log: (line) => lines.push(line) } });
    expect(b.handle.metrics().duties?.drain.held).toBe(false);
    const confirmations = async (): Promise<unknown[]> =>
      (await readJournal(d.journalPath)).batches.flatMap((batch) => batch.records.flatMap((r) => (r.kind === 'state' && r.key === CHECKPOINTS_ENABLED_KEY ? [r.value] : [])));
    // B's first confirmation commit finds its fence stale: just before it, its own claim is restated under a new
    // version, as another copy's compaction does (NEW-1).
    const bStore = b.journal!.store()!;
    const commit = bStore.commit.bind(bStore);
    let restated = 0;
    vi.spyOn(bStore, 'commit').mockImplementation(async (batch, opts) => {
      if (restated === 0 && batch.put !== undefined && Object.hasOwn(batch.put, CHECKPOINTS_ENABLED_KEY)) {
        restated += 1;
        const claim = await bStore.get(dutyKey('drain'));
        expect(await commit({ put: { [dutyKey('drain')]: claim!.value } })).toEqual({ ok: true });
      }
      return commit(batch, opts);
    });
    await stop(a);
    await b.journal!.duties()!.tick();
    const claimed = b.handle.metrics().duties!.drain;
    expect(claimed.held).toBe(true);
    expect(restated).toBe(1);
    // The refused attempt is logged; nothing is written yet.
    await vi.waitFor(() => expect(lines).toContain(confirmationNotWrittenLine(head)), { timeout: 30_000, interval: 10 });
    // Evidence to send: the drain's next cycle writes the record with the renewed fence, while B keeps the duty.
    const evidenceHead = (await journalEvidence(b)).filter((r) => r.seq <= head).pop()!;
    await vi.waitFor(
      async () => {
        await ping(b);
        await drained(b);
        expect(await confirmations()).toEqual([{ v: 0, seq: head, evidenceSeq: evidenceHead.evidenceSeq, ts: expect.any(Number) }]);
      },
      { timeout: 30_000, interval: 50 },
    );
    const after = b.handle.metrics().duties!.drain;
    expect(after).toEqual({ ...claimed, held: true });
    expect(lines.filter((line) => line === confirmationNotWrittenLine(head))).toHaveLength(1);
    // Once written, later cycles write nothing more.
    await ping(b);
    await drained(b);
    await stop(b);
    expect(await confirmations()).toHaveLength(1);
  }, 60_000);

  /** A journal's get and commit over the confirmation's key; the first `winners.length` commits lose a race to a copy that writes the record naming that seq. */
  function journal(start?: unknown, winners: readonly number[] = []) {
    let held: { version: number; value: unknown } | undefined = start === undefined ? undefined : { version: 4, value: start };
    const commits: { expect?: Readonly<Record<string, number>>; put: Readonly<Record<string, unknown>> }[] = [];
    const losing = [...winners];
    return {
      commits,
      value: () => held?.value,
      get: async (_key: string, opts?: { readonly fresh?: boolean }) => {
        expect(opts).toEqual({ fresh: true });
        return held;
      },
      commit: async (batch: { readonly expect?: Readonly<Record<string, number>>; readonly put: Readonly<Record<string, unknown>> }) => {
        commits.push(batch);
        const winner = losing.shift();
        if (winner !== undefined) {
          held = { version: (held?.version ?? 0) + 1, value: { v: 0, seq: winner, evidenceSeq: 1, ts: 1 } };
          return { ok: false as const, conflict: `version:${CHECKPOINTS_ENABLED_KEY}` };
        }
        held = { version: (held?.version ?? 0) + 1, value: batch.put[CHECKPOINTS_ENABLED_KEY] };
        return { ok: true as const };
      },
    };
  }

  it('writeCheckpointConfirmation: nothing when the record already names the seq; else a fenced compare-and-set that also clears the last known anchor, read again after a conflict, at most three times', async () => {
    const enable = { seq: 9, evidenceSeq: 4 };
    const fence = { 'mcpack/duty/drain': 3 };
    const already = journal({ v: 0, seq: 9, evidenceSeq: 4, ts: 1 });
    expect(await writeCheckpointConfirmation(already, enable, 7, fence)).toBe(true);
    expect(already.commits).toEqual([]);
    const absent = journal();
    expect(await writeCheckpointConfirmation(absent, enable, 7, fence)).toBe(true);
    expect(absent.commits).toEqual([{ expect: { ...fence, [CHECKPOINTS_ENABLED_KEY]: 0 }, put: { [CHECKPOINTS_ENABLED_KEY]: { v: 0, seq: 9, evidenceSeq: 4, ts: 7 }, [ANCHOR_KEY]: null } }]);
    // An older confirmation (another seq) is replaced, at its version.
    const older = journal({ v: 0, seq: 2, evidenceSeq: 1, ts: 1 });
    expect(await writeCheckpointConfirmation(older, enable, 7, fence)).toBe(true);
    expect(older.commits[0]!.expect).toEqual({ ...fence, [CHECKPOINTS_ENABLED_KEY]: 4 });
    expect(older.value()).toEqual({ v: 0, seq: 9, evidenceSeq: 4, ts: 7 });
    // Another copy wrote this very confirmation meanwhile: read again, and nothing more written.
    const raced = journal(undefined, [9]);
    expect(await writeCheckpointConfirmation(raced, enable, 7, fence)).toBe(true);
    expect(raced.commits).toHaveLength(1);
    // Three lost races on the record: not written.
    const busy = journal(undefined, [1, 2, 3]);
    expect(await writeCheckpointConfirmation(busy, enable, 7, fence)).toBe(false);
    expect(busy.commits).toHaveLength(3);
  });

  it('the drain duty\'s start: writes a confirmation left unwritten, then forgets it; without one or without the duty, nothing; a failure is logged and kept for the next time', async () => {
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    const duty = (fence: Record<string, number> | null) => ({ fence: () => fence }) as never;
    const slot: { confirmation?: { seq: number; evidenceSeq: number } | null; drainDuty?: never } = { confirmation: { seq: 9, evidenceSeq: 4 }, drainDuty: duty({ e: 1 }) };
    const j = journal();
    await writeUnwrittenConfirmation(slot, j, () => 7, log);
    expect(j.value()).toEqual({ v: 0, seq: 9, evidenceSeq: 4, ts: 7 });
    expect(slot.confirmation).toBeNull();
    await writeUnwrittenConfirmation(slot, j, () => 8, log);
    expect(j.commits).toHaveLength(1);
    // Not the holder (no fence): nothing.
    const notHolder = { confirmation: { seq: 9, evidenceSeq: 4 }, drainDuty: duty(null) };
    await writeUnwrittenConfirmation(notHolder, journal(), () => 7, log);
    expect(notHolder.confirmation).not.toBeNull();
    // Conflicts each time: logged, kept. (Each case is its own claim: the line is logged once per claim.)
    const busy = () => ({ confirmation: { seq: 9, evidenceSeq: 4 }, drainDuty: duty({ e: 1 }) });
    const conflicted = busy();
    await writeUnwrittenConfirmation(conflicted, journal(undefined, [1, 2, 3]), () => 7, log);
    expect(conflicted.confirmation).not.toBeNull();
    // A journal that fails: logged, kept.
    const failing = { get: async () => Promise.reject(new Error('the journal failed')), commit: async () => ({ ok: true as const }) };
    const failed = busy();
    await writeUnwrittenConfirmation(failed, failing, () => 7, log);
    expect(failed.confirmation).not.toBeNull();
    await writeUnwrittenConfirmation(busy(), { ...failing, get: async () => Promise.reject('down') }, () => 7, log);
    expect(lines).toEqual([confirmationNotWrittenLine(9), confirmationNotWrittenLine(9, new Error('the journal failed')), confirmationNotWrittenLine(9, 'down')]);
    expect(lines[0]).toBe(
      "MCPack: the record of config.evidence.enableCheckpointsAtSeq = 9 (mcpack/checkpoints-enabled) couldn't be written yet (another write kept conflicting); " +
        "this copy tries again before its drain's next send, and whenever it takes the drain duty. Checkpoints are anchored meanwhile.",
    );
    expect(lines[1]).toContain("couldn't be written yet (the journal failed);");
    expect(lines[2]).toContain("couldn't be written yet (down);");
  });

  it('retries: the line once per claim however many attempts fail, again after a new claim; attempts made at once share one; the record written by another copy clears it', async () => {
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    const slot: { confirmation?: { seq: number; evidenceSeq: number } | null; confirmationLogged?: boolean; drainDuty?: never } = {
      confirmation: { seq: 9, evidenceSeq: 4 },
      drainDuty: ({ fence: () => ({ e: 1 }) }) as never,
    };
    for (let i = 0; i < 3; i += 1) await writeUnwrittenConfirmation(slot, journal(undefined, [1, 2, 3]), () => 7, log);
    expect(lines).toEqual([confirmationNotWrittenLine(9)]);
    // A new claim (the drain duty's start) logs a failure again.
    slot.confirmationLogged = false;
    await writeUnwrittenConfirmation(slot, journal(undefined, [1, 2, 3]), () => 7, log);
    expect(lines).toEqual([confirmationNotWrittenLine(9), confirmationNotWrittenLine(9)]);
    // Two attempts at once (the duty's start and a send cycle): one read, one commit.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = journal();
    const reads = { count: 0 };
    const held = { ...slow, get: async (key: string, opts?: { readonly fresh?: boolean }) => (reads.count += 1, await gate, slow.get(key, opts)) };
    const both = Promise.all([writeUnwrittenConfirmation(slot, held, () => 7, log), writeUnwrittenConfirmation(slot, held, () => 7, log)]);
    release();
    await both;
    expect(reads.count).toBe(1);
    expect(slow.commits).toHaveLength(1);
    expect(slot.confirmation).toBeNull();
    // Another copy wrote it: read, nothing written, cleared.
    const other = { confirmation: { seq: 9, evidenceSeq: 4 }, drainDuty: ({ fence: () => ({ e: 1 }) }) as never };
    const written = journal({ v: 0, seq: 9, evidenceSeq: 4, ts: 1 });
    await writeUnwrittenConfirmation(other, written, () => 7, log);
    expect(written.commits).toEqual([]);
    expect(other.confirmation).toBeNull();
  });

  it('a commit refused on the drain duty\'s fence (carry 27): reported to the duty at once and not tried again with that fence; the copy logs it and keeps the confirmation', async () => {
    const fence = { 'mcpack/duty/drain': 3 };
    const stale = () => {
      const commits: unknown[] = [];
      return {
        commits,
        get: async () => undefined,
        commit: async (batch: unknown) => {
          commits.push(batch);
          return { ok: false as const, conflict: 'version:mcpack/duty/drain' };
        },
      };
    };
    const reported: Readonly<Record<string, number>>[] = [];
    const j = stale();
    expect(await writeCheckpointConfirmation(j, { seq: 9, evidenceSeq: 4 }, 7, fence, (f) => reported.push(f))).toBe(false);
    expect(reported).toEqual([fence]);
    expect(j.commits).toHaveLength(1);
    // Without a listener, the same answer.
    expect(await writeCheckpointConfirmation(stale(), { seq: 9, evidenceSeq: 4 }, 7, fence)).toBe(false);
    // Through the drain duty's start: the duty is told; the line is logged; the confirmation waits for the next takeover.
    const told: Readonly<Record<string, number>>[] = [];
    const lines: string[] = [];
    const slot = { confirmation: { seq: 9, evidenceSeq: 4 }, drainDuty: { fence: () => fence, fenceRefused: (f: Readonly<Record<string, number>>) => told.push(f) } as never };
    await writeUnwrittenConfirmation(slot, stale(), () => 7, (line) => lines.push(line));
    expect(told).toEqual([fence]);
    expect(lines).toEqual([confirmationNotWrittenLine(9)]);
    expect(slot.confirmation).not.toBeNull();
  });
});

describe('CK-4: the reference store refuses a non-extending append and acknowledges an equal one again', () => {
  const head = (fill: string) => `sha384:${fill.repeat(48)}` as const;
  const first: Checkpoint = { v: 0, deployment: DEPLOYMENT, seq: 10, head: head('aa'), evidenceSeq: 4, evidenceHead: head('ab'), policyHash: POLICY_HASH, setting: SETTING, ts: 1, prev: null };
  const second: Checkpoint = { ...first, seq: 20, evidenceSeq: 9, ts: 2, prev: checkpointDigest(first) };

  async function table(store: CheckpointStore): Promise<void> {
    expect(await store.latest(signal())).toBeNull();
    expect(await store.append({ ...first, prev: head('cc') }, signal())).toEqual({ ok: false, reason: 'conflict' });
    expect(await store.append(first, signal())).toEqual({ ok: true });
    expect(await store.append(first, signal())).toEqual({ ok: true });
    expect(await store.append({ ...second, seq: 10 }, signal())).toEqual({ ok: false, reason: 'conflict' });
    expect(await store.append({ ...second, evidenceSeq: 3 }, signal())).toEqual({ ok: false, reason: 'conflict' });
    expect(await store.append({ ...second, prev: null }, signal())).toEqual({ ok: false, reason: 'conflict' });
    expect(await store.append({ ...second, prev: head('cc') }, signal())).toEqual({ ok: false, reason: 'conflict' });
    expect(await store.append({ ...first, ts: 5 }, signal())).toEqual({ ok: false, reason: 'conflict' });
    expect(await store.append(second, signal())).toEqual({ ok: true });
    expect(await store.append(second, signal())).toEqual({ ok: true });
    expect(await store.latest(signal())).toEqual(second);
  }

  it('CK-4: the reference store (compare-and-append in memory)', async () => {
    const store = memoryCheckpointStore();
    await table(store);
    expect(store.held).toEqual([first, second]);
  });

  it("CK-4: the file sink's local store, the same rules over checkpoints.jsonl (one canonical line each)", async () => {
    const dir = join(await tempDir(), 'sink');
    await table(fileEvidenceSink({ dir }).checkpoints!);
    const text = readFileSync(join(dir, CHECKPOINTS_FILE), 'utf8');
    expect(text).toBe(`${canonicalise(first, { undefinedMembers: 'omit' })}\n${canonicalise(second, { undefinedMembers: 'omit' })}\n`);
    expect(parseCheckpointsFile(text)).toEqual({ checkpoints: [first, second], tornLine: false });
  });

  it('the local store reports a file it cannot open as an error, not as an empty store', async () => {
    const dir = join(await tempDir(), 'sink');
    const denied = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    const io: FileSinkIo = {
      mkdir: (path, options) => fsp.mkdir(path, options),
      readdir: (path) => fsp.readdir(path),
      open: (path, flags, mode) => (path.endsWith(CHECKPOINTS_FILE) ? Promise.reject(denied) : fsp.open(path, flags, mode)),
    };
    const store = createFileEvidenceSink({ dir }, io).checkpoints!;
    await expect(store.latest(signal())).rejects.toThrow('EACCES');
    await expect(store.append({ v: 0, deployment: DEPLOYMENT, seq: 1, head: POLICY_HASH, evidenceSeq: 1, evidenceHead: POLICY_HASH, policyHash: POLICY_HASH, setting: SETTING, ts: 0, prev: null }, signal())).rejects.toThrow('EACCES');
  });

  it("the local store ignores an append that never completed, and cuts it before the next; a bad last line is an error", async () => {
    const dir = join(await tempDir(), 'sink');
    const store = fileEvidenceSink({ dir }).checkpoints!;
    const file = join(dir, CHECKPOINTS_FILE);
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, '{"v":0,"depl');
    expect(await store.latest(signal())).toBeNull();
    expect(await store.append(first, signal())).toEqual({ ok: true });
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n\n{"v":0,"seq":`);
    expect(await store.latest(signal())).toEqual(first);
    expect(await store.append(second, signal())).toEqual({ ok: true });
    expect(readFileSync(file, 'utf8')).toBe(`${canonicalise(first, { undefinedMembers: 'omit' })}\n\n\n${canonicalise(second, { undefinedMembers: 'omit' })}\n`);
    writeFileSync(file, 'not json\n');
    await expect(store.latest(signal())).rejects.toThrow("the last line of checkpoints.jsonl isn't JSON");
    writeFileSync(file, '{"v":0}\n');
    await expect(store.latest(signal())).rejects.toThrow("the last line of checkpoints.jsonl isn't a checkpoint: its fields are");
    writeFileSync(file, `${'x'.repeat(70_000)}\n`);
    await expect(store.latest(signal())).rejects.toThrow('checkpoints.jsonl has a line over 65536 bytes');
    writeFileSync(file, `${canonicalise(first, { undefinedMembers: 'omit' })}\n${'\n'.repeat(70_000)}`);
    await expect(store.latest(signal())).rejects.toThrow('checkpoints.jsonl has no checkpoint line in its last 65536 bytes');
    // A torn line can be longer than the window (Phase 22): what a crash lost reads as zeros.
    for (const before of ['', `${canonicalise(first, { undefinedMembers: 'omit' })}\n`]) {
      writeFileSync(file, before + '\0'.repeat(200_000));
      expect(await store.latest(signal())).toEqual(before === '' ? null : first);
      expect(await store.append(before === '' ? first : second, signal())).toEqual({ ok: true });
      expect(await store.latest(signal())).toEqual(before === '' ? first : second);
      expect(readFileSync(file, 'utf8')).not.toContain('\0');
    }
    const aborted = new AbortController();
    aborted.abort(new Error('stopped'));
    await expect(store.append(first, aborted.signal)).rejects.toThrow('stopped');
  });
});

describe("B-20-7 (§2.3 rule 5): the reference store refuses a malformed checkpoint and another deployment's", () => {
  const S = 'SENTINEL-cp-8b17';
  const head = (fill: string) => `sha384:${fill.repeat(48)}` as const;
  const mine: Checkpoint = { v: 0, deployment: DEPLOYMENT, seq: 10, head: head('a1'), evidenceSeq: 4, evidenceHead: head('a2'), policyHash: POLICY_HASH, setting: SETTING, ts: 1, prev: null };
  const next: Checkpoint = { ...mine, seq: 20, head: head('a3'), evidenceSeq: 9, ts: 2, prev: checkpointDigest(mine) };
  const OTHER = "MCPack: the checkpoint store holds another deployment's chain, so it refused this checkpoint.";
  const refused = (problem: string) => `MCPack: the checkpoint store refused a checkpoint that isn't valid: ${problem}.`;

  /** How `promise` rejected: never `ok`, never `conflict`. */
  async function rejection(promise: Promise<unknown>): Promise<Error> {
    const settled = await promise.then(
      (answer) => ({ answer }),
      (error: unknown) => ({ error }),
    );
    expect(settled).not.toHaveProperty('answer');
    const { error } = settled as { error: unknown };
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }

  /** The file store over `dir`, recording every call it makes to the filesystem. */
  function counted(dir: string) {
    const calls: string[] = [];
    const io: FileSinkIo = {
      mkdir: (path, options) => (calls.push('mkdir'), fsp.mkdir(path, options)),
      readdir: (path) => (calls.push('readdir'), fsp.readdir(path)),
      open: (path, flags, mode) => (calls.push(`open ${flags}`), fsp.open(path, flags, mode)),
    };
    return { store: createFileEvidenceSink({ dir }, io).checkpoints!, calls };
  }

  it("learns its deployment from its first append, then refuses another deployment's well-formed checkpoint and writes nothing", async () => {
    const dir = join(await tempDir(), 'sink');
    const store = fileEvidenceSink({ dir }).checkpoints!;
    expect(await store.append(mine, signal())).toEqual({ ok: true });
    // Their first checkpoint (by the chain rule alone, a conflict), and one extending ours (by the chain rule alone, accepted).
    for (const theirs of [{ ...mine, deployment: 'other-deployment' }, { ...next, deployment: 'other-deployment' }]) {
      expect((await rejection(store.append(theirs, signal()))).message).toBe(OTHER);
    }
    expect(await store.latest(signal())).toEqual(mine);
    expect(readFileSync(join(dir, CHECKPOINTS_FILE), 'utf8')).toBe(`${canonicalise(mine, { undefinedMembers: 'omit' })}\n`);
    // Its own chain goes on.
    expect(await store.append(next, signal())).toEqual({ ok: true });
    expect(await store.latest(signal())).toEqual(next);
  });

  it("an empty store accepts any deployment's first checkpoint, and from then on serves that one (rule 1)", async () => {
    const dir = join(await tempDir(), 'sink');
    const store = fileEvidenceSink({ dir }).checkpoints!;
    const theirs = { ...mine, deployment: 'other-deployment' };
    expect(await store.append(theirs, signal())).toEqual({ ok: true });
    expect((await rejection(store.append(mine, signal()))).message).toBe(OTHER);
    expect(await store.latest(signal())).toEqual(theirs);
  });

  it('refuses a malformed checkpoint before any read, lock or file creation, quoting none of it, and the history stays', async () => {
    const { ts: _ts, ...withoutTs } = next;
    // Each carries the sentinel; the shape check comes before the deployment check, so a sentinel deployment is refused as malformed.
    const cases: [unknown, string][] = [
      [S, 'it is not an object'],
      [[S], 'it is not an object'],
      [{ ...next, [S]: S }, 'its fields are not exactly the ten Checkpoint fields'],
      [{ ...withoutTs, deployment: S }, 'its fields are not exactly the ten Checkpoint fields'],
      [{ ...next, v: 1, deployment: S }, 'v is not 0'],
      [{ ...next, head: `sha384:${S}` }, 'head is not a digest'],
      [{ ...next, evidenceSeq: next.seq + 1, deployment: S }, 'evidenceSeq is not a whole number from 1 to seq'],
    ];
    const emptyDir = join(await tempDir(), 'empty');
    const empty = counted(emptyDir);
    for (const [cp, problem] of cases) {
      const error = await rejection(empty.store.append(cp as Checkpoint, signal()));
      expect(error.message).toBe(refused(problem));
      expect(error.message).not.toContain(S);
    }
    expect(empty.calls).toEqual([]);
    expect(existsSync(emptyDir)).toBe(false);

    const heldDir = join(await tempDir(), 'held');
    const held = counted(heldDir);
    expect(await held.store.append(mine, signal())).toEqual({ ok: true });
    const before = held.calls.length;
    for (const [cp, problem] of cases) expect((await rejection(held.store.append(cp as Checkpoint, signal()))).message).toBe(refused(problem));
    expect(held.calls).toHaveLength(before);
    expect(readFileSync(join(heldDir, CHECKPOINTS_FILE), 'utf8')).toBe(`${canonicalise(mine, { undefinedMembers: 'omit' })}\n`);
    expect(await held.store.latest(signal())).toEqual(mine);
  });

  it("§2.4 through the file store: latest returns a later version's last line as it is; append still refuses it; other lines fail as before", async () => {
    const dir = join(await tempDir(), 'later');
    const file = join(dir, CHECKPOINTS_FILE);
    const store = fileEvidenceSink({ dir }).checkpoints!;
    mkdirSync(dir, { recursive: true });
    // A later format's line, whatever its shape: the gate names its version (readLatestCheckpoint), not the store.
    const later = { v: 2, deployment: DEPLOYMENT, addedInVersion2: S };
    writeFileSync(file, `${canonicalise(mine, { undefinedMembers: 'omit' })}\n${canonicalise(later, { undefinedMembers: 'omit' })}\n`);
    expect(await store.latest(signal())).toEqual(later);
    writeFileSync(file, '{"v":1}\n');
    expect(await store.latest(signal())).toEqual({ v: 1 });
    // Appending is unchanged: a last line this store can't read refuses the append, and nothing is written.
    await expect(store.append(mine, signal())).rejects.toThrow("MCPack: the last line of checkpoints.jsonl isn't a checkpoint: its fields are not exactly the ten Checkpoint fields.");
    expect(readFileSync(file, 'utf8')).toBe('{"v":1}\n');
    // Not a later version: v isn't a whole number from 1, or the line isn't a JSON object.
    for (const line of ['{"v":"1"}', '{"v":1.5}', '{"v":-1}', '{"v":null}', '[1]']) {
      writeFileSync(file, `${line}\n`);
      await expect(store.latest(signal())).rejects.toThrow("MCPack: the last line of checkpoints.jsonl isn't a checkpoint: ");
    }
  });

  it("§2.4 with the default file sink: a version 1 line from a newer MCPack makes startup refuse, naming version 1, and nothing is appended", async () => {
    const d = await deployment();
    const first = await d.start();
    await ping(first);
    await drained(first);
    await stop(first);
    const file = join(d.journalDir, 'evidence', CHECKPOINTS_FILE);
    const written = parseCheckpointsFile(readFileSync(file, 'utf8'));
    if ('problem' in written) throw new Error(written.problem);
    const top = written.checkpoints[written.checkpoints.length - 1]!;
    // What a newer MCPack's store might write: version 1, with a field version 0 doesn't know.
    const later = canonicalise({ ...top, v: 1, seq: top.seq + 100, prev: checkpointDigest(top), addedInVersion1: 'x' }, { undefinedMembers: 'omit' });
    writeFileSync(file, `${readFileSync(file, 'utf8')}${later}\n`);
    const before = readFileSync(file, 'utf8');
    await expect(d.start()).rejects.toThrow(checkpointVersionUnknown(1));
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('§2.4: a startup whose store holds a version 1 checkpoint refuses, naming version 1, and appends nothing', async () => {
    const d = await deployment();
    const store = memoryCheckpointStore([{ ...mine, v: 1 } as unknown as Checkpoint]);
    await expect(d.start({ evidence: { sink: anchoredSink(store) } })).rejects.toThrow(checkpointVersionUnknown(1));
    expect(store.log.filter((entry) => entry.startsWith('append'))).toEqual([]);
  });
});

// ─── The checkpoint module's edges ─────────────────────────────────────────────

describe('checkpoints: validation, the store read, the matcher and the file format', () => {
  const H = (fill: string) => `sha384:${fill.repeat(48)}` as const;
  const base: Checkpoint = { v: 0, deployment: DEPLOYMENT, seq: 3, head: H('11'), evidenceSeq: 2, evidenceHead: H('22'), policyHash: POLICY_HASH, setting: SETTING, ts: 0, prev: null };

  it('checkpointProblem names what is wrong', () => {
    expect(checkpointProblem(base)).toBeNull();
    expect(checkpointProblem({ ...base, prev: H('33') })).toBeNull();
    const cases: [unknown, string][] = [
      [null, 'it is not an object'],
      [[], 'it is not an object'],
      [{ ...base, extra: 1 }, 'its fields are not exactly the ten Checkpoint fields'],
      [{}, 'its fields are not exactly the ten Checkpoint fields'],
      [{ ...base, v: 1 }, 'v is not 0'],
      [{ ...base, deployment: 'a b' }, 'deployment is not a deployment ID'],
      [{ ...base, seq: 0 }, 'seq is not a whole number from 1'],
      [{ ...base, evidenceSeq: 4 }, 'evidenceSeq is not a whole number from 1 to seq'],
      [{ ...base, head: 'sha384:zz' }, 'head is not a digest'],
      [{ ...base, evidenceHead: 1 }, 'evidenceHead is not a digest'],
      [{ ...base, policyHash: `sha256:${'1'.repeat(64)}` }, 'policyHash is not a sha384 digest'],
      [{ ...base, setting: { alg: 'md5' } }, 'setting is not a hash setting'],
      [{ ...base, ts: -1 }, 'ts is not a whole number of milliseconds'],
      [{ ...base, prev: 'x' }, 'prev is neither null nor a digest'],
    ];
    for (const [value, text] of cases) expect(checkpointProblem(value)).toContain(text);
  });

  it('20-RV-5 (#14): the field names are compared one by one, so a name holding a comma can\'t stand in for two', () => {
    const { deployment: _d, evidenceHead: _e, ...rest } = base;
    const merged = { ...rest, 'deployment,evidenceHead': base.deployment };
    // Joined with commas, its sorted names read exactly as the ten fields do.
    expect(Object.keys(merged).sort().join(',')).toBe(Object.keys(base).sort().join(','));
    expect(checkpointProblem(merged)).toBe('its fields are not exactly the ten Checkpoint fields');
    const { ts: _t, prev: _p, ...front } = base;
    expect(checkpointProblem({ ...front, 'prev,ts': null })).toBe('its fields are not exactly the ten Checkpoint fields');
  });

  it('B-20-7: checkpointProblem quotes nothing it was given: the three texts that did are fixed', () => {
    const S = 'SENTINEL-cp-5d2a';
    const quoting: [unknown, string][] = [
      [S, 'it is not an object'],
      [[S], 'it is not an object'],
      [{ ...base, [S]: S }, 'its fields are not exactly the ten Checkpoint fields'],
      [{ [S]: 1 }, 'its fields are not exactly the ten Checkpoint fields'],
      [{ ...base, v: S }, 'v is not 0'],
      [{ ...base, v: 7341 }, 'v is not 0'],
    ];
    for (const [value, text] of quoting) expect(checkpointProblem(value)).toBe(text);
  });

  it('appendVerdict and checkpointDigest follow the setting\'s method', () => {
    const sha512 = { ...base, setting: { ...SETTING, alg: 'sha512' as const } };
    expect(checkpointDigest(sha512)).toMatch(/^sha512:[0-9a-f]{128}$/);
    expect(appendVerdict(null, base)).toBe('append');
    expect(appendVerdict(null, { ...base, prev: H('44') })).toBe('conflict');
    expect(appendVerdict(base, base)).toBe('equal');
    expect(appendVerdict(base, { ...base, seq: 4, prev: checkpointDigest(base) })).toBe('append');
    expect(appendVerdict(base, { ...base, seq: 4, evidenceSeq: 2, prev: checkpointDigest(base) })).toBe('append');
  });

  it('readLatestCheckpoint refuses an invalid answer, another deployment, a throw and a timeout; an empty store is null', async () => {
    const store = (latest: () => Promise<unknown>): CheckpointStore => ({ location: 'remote', destination: 'test:location-1524', append: async () => ({ ok: true }), latest: latest as CheckpointStore['latest'] });
    const read = (s: CheckpointStore, timer?: CheckpointTimer) => readLatestCheckpoint(s, { deployment: DEPLOYMENT, ...(timer === undefined ? {} : { timer }) });
    expect(await read(store(async () => null))).toBeNull();
    expect(await read(store(async () => base))).toEqual(base);
    await expect(read(store(async () => ({ v: 0 })))).rejects.toThrow(checkpointStoreInvalid(checkpointProblem({ v: 0 })!));
    // §2.4: a whole-number version other than 0 is named (a later format, which this gate can't read); anything else gets the fixed texts.
    await expect(read(store(async () => ({ ...base, v: 1 })))).rejects.toThrow(
      "MCPack: the checkpoint store's latest checkpoint has version 1, which this gate can't read (it reads version 0); the gate won't start without comparing the journal with it.",
    );
    expect(checkpointVersionUnknown(1)).toBe(
      "MCPack: the checkpoint store's latest checkpoint has version 1, which this gate can't read (it reads version 0); the gate won't start without comparing the journal with it.",
    );
    await expect(read(store(async () => ({ v: 2, deployment: DEPLOYMENT, shape: 'new' })))).rejects.toThrow(checkpointVersionUnknown(2));
    for (const v of [-1, 1.5, '1', 2 ** 53, null]) {
      await expect(read(store(async () => ({ ...base, v })))).rejects.toThrow(checkpointStoreInvalid('v is not 0'));
    }
    await expect(read(store(async () => [1]))).rejects.toThrow(checkpointStoreInvalid('it is not an object'));
    await expect(read(store(async () => ({ ...base, deployment: 'other' })))).rejects.toThrow(checkpointOtherDeployment('other', DEPLOYMENT));
    await expect(read(store(async () => Promise.reject('down')))).rejects.toThrow(checkpointStoreFailed('down'));
    expect(checkpointStoreFailed('down')).toContain('(the string "down")');
    await expect(read(store(() => new Promise(() => undefined)), (_ms, fire) => (fire(), () => undefined))).rejects.toThrow(checkpointStoreUnreachable(10_000));
    await expect(readLatestCheckpoint(store(() => new Promise(() => undefined)), { deployment: DEPLOYMENT, timeoutMs: 20 })).rejects.toThrow('within 0.02 s');
  });

  it('the matcher names each kind of divergence, and a checkpoint before the journal (compaction)', () => {
    const b = new JournalBuilder();
    b.add([firstCheckpoint(), writerRecord(1)]);
    b.add([callRecord(SETTING, 'dec_1')]);
    b.add([callRecord(SETTING, 'dec_2')]);
    const records = b.batches.flatMap((x) => x.records);
    const at = (seq: number) => records.find((r) => seqOf(r) === seq)!;
    const ev = (seq: number) => at(seq).kind === 'evidence' ? (at(seq) as Extract<JournalRecord, { kind: 'evidence' }>).record : undefined;
    const good: Checkpoint = { ...base, seq: 4, head: hashOf(at(4)) as Checkpoint['head'], evidenceSeq: 3, evidenceHead: ev(4)!.hash, prev: null };
    const list: Checkpoint[] = [
      good,
      { ...good, seq: 9 },
      { ...good, evidenceSeq: 4 },
      { ...good, head: H('99') },
      { ...good, seq: 3, head: hashOf(at(3)) as Checkpoint['head'], evidenceSeq: 2, evidenceHead: H('98') },
      { ...good, setting: { ...SETTING, contentKeyId: 'c2' } },
    ];
    const m = new CheckpointMatcher(list);
    expect(m.firstSeq).toBeNull();
    for (const r of records) m.observe(r);
    expect([m.firstSeq, m.headSeq, m.evidenceSeq]).toEqual([1, 4, 3]);
    expect(m.divergenceOf(0)).toBeNull();
    expect(m.divergenceOf(1)).toMatchObject({ kind: 'behind', found: 4, message: behindCheckpointStore(4, 9) });
    expect(m.divergenceOf(2)).toMatchObject({ kind: 'evidence_behind', found: 3 });
    expect(m.divergenceOf(3)).toMatchObject({ kind: 'head', found: hashOf(at(4)) });
    expect(m.divergenceOf(4)).toMatchObject({ kind: 'evidence_head', found: ev(3)!.hash, message: rewrittenAtCheckpoint('evidence', 2, ev(3)!.hash, list[4]!) });
    expect(m.divergenceOf(5)).toMatchObject({ kind: 'setting', found: SETTING });
    // Nothing observed: the setting is none.
    expect(new CheckpointMatcher([{ ...good, seq: 1, evidenceSeq: 1 }]).divergenceOf(0)).toMatchObject({ kind: 'behind', found: 0 });
    expect(settingDiffersAtCheckpoint(null, good)).toContain("hash setting after seq 4 is none, but");

    // A compaction snapshot starts at a restatement: a checkpoint before it can't be compared; one whose evidence record is before it compares by seq.
    const r = new JournalBuilder();
    r.add([restatement()], { start: { seq: 50, evidenceSeq: 20, prev: H('aa'), evidencePrev: H('bb') } });
    r.add([callRecord(SETTING, 'dec_3')]);
    const snap = r.batches.flatMap((x) => x.records);
    const m2 = new CheckpointMatcher([{ ...good, seq: 10 }, { ...good, seq: 51, head: hashOf(snap[1]!) as Checkpoint['head'], evidenceSeq: 15 }]);
    for (const x of snap) m2.observe(x);
    expect(m2.divergenceOf(0)).toMatchObject({ kind: 'before_journal', found: 50, message: checkpointBeforeJournal(50, { ...good, seq: 10 }) });
    expect(divergenceDescription(m2.divergenceOf(0)!)).toBe("the checkpoint's seq 10 is before the journal's first record (seq 50)");
    expect(m2.divergenceOf(1)).toBeNull();
  });

  it('compareJournalFile reads the journal once and gives the first divergence in list order', async () => {
    const dir = await tempDir();
    const path = join(dir, 'journal');
    const b = new JournalBuilder();
    b.add([firstCheckpoint(), writerRecord(1)]);
    b.add([callRecord(SETTING, 'dec_1')]);
    b.writeTo(path);
    const r3 = b.batches[1]!.records[0]!;
    const good: Checkpoint = { ...base, seq: 3, head: hashOf(r3) as Checkpoint['head'], evidenceSeq: 2, evidenceHead: hashOf(r3) as Checkpoint['head'] };
    expect(await compareJournalFile(path, createFileOps(), [good])).toBeNull();
    expect(await compareJournalFile(path, createFileOps(), [good, { ...good, seq: 8 }, { ...good, head: H('77') }])).toMatchObject({ kind: 'behind', index: 1 });
  });

  it('parseCheckpointsFile: the format, a torn last line, and each broken line by number', () => {
    const one = { ...base, seq: 3 };
    const two = { ...base, seq: 5, evidenceSeq: 3, prev: checkpointDigest(one) };
    const line = (cp: unknown) => canonicalise(cp, { undefinedMembers: 'omit' });
    expect(parseCheckpointsFile('')).toEqual({ checkpoints: [], tornLine: false });
    expect(parseCheckpointsFile(`${line(one)}\n\n${line(two)}\n{"v":`)).toEqual({ checkpoints: [one, two], tornLine: true });
    expect(parseCheckpointsFile(`${line(one)}\nnope\n`)).toEqual({ line: 2, problem: 'not JSON' });
    expect(parseCheckpointsFile(`${line(one)}\n{"v":0}\n`)).toMatchObject({ line: 2, problem: expect.stringContaining('its fields are') });
    expect(parseCheckpointsFile(`${JSON.stringify(one, null, 1).replace(/\n/g, '')}\n`)).toEqual({ line: 1, problem: 'not in canonical JSON (RFC 8785)' });
    expect(parseCheckpointsFile(`${line(two)}\n`)).toEqual({ line: 1, problem: 'the first checkpoint names a predecessor' });
    expect(parseCheckpointsFile(`${line(one)}\n${line({ ...two, seq: 3 })}\n`)).toEqual({ line: 2, problem: "it doesn't extend the line before (prev, seq or evidenceSeq)" });
    expect(parseCheckpointsFile(`${line(one)}\n${line({ ...two, deployment: 'other' })}\n`)).toEqual({ line: 2, problem: 'it names the deployment "other", not "cp-test"' });
  });
});

describe('startup anchor: the extend step', () => {
  const H = (fill: string) => `sha384:${fill.repeat(48)}` as const;

  async function anchorOver(store: CheckpointStore, options: { readonly records?: JournalRecord[]; readonly declared?: boolean } = {}) {
    const dir = await tempDir();
    const path = join(dir, 'journal');
    const b = new JournalBuilder();
    b.add([firstCheckpoint(), writerRecord(1)]);
    b.add([callRecord(SETTING, 'dec_1')]);
    b.add([switchCheckpoint({ ...SETTING, contentKeyId: 'c2' })]);
    b.writeTo(path);
    const anchor = await readStartupAnchor({ store, deployment: DEPLOYMENT, declared: options.declared ?? true });
    for (const r of b.batches.flatMap((x) => x.records)) anchor.observe(r);
    const context = { commit: async () => ({ ok: true }), journalPath: path, fileOps: createFileOps(), gateNow: () => 5 };
    return { anchor, context, b };
  }

  it('refuses to extend without a comparison, a store that keeps changing, one that went back, a divergence after a conflict, and a failed append', async () => {
    const store = memoryCheckpointStore();
    const { anchor, context, b } = await anchorOver(store);
    await expect(anchor.extend(context)).rejects.toThrow("MCPack: internal: the checkpoint store's latest wasn't compared with the journal.");
    anchor.verify({ status: 'empty', headSeq: 0, evidenceSeq: 0 });
    // Before each append another writer anchors seq 1 again (a new ts each time): every read matches the journal, every append conflicts.
    const first = b.batches[0]!.records[0]!;
    let pushes = 0;
    store.beforeAppend = () => {
      pushes += 1;
      const top = store.held[store.held.length - 1] ?? null;
      store.held.push({ v: 0, deployment: DEPLOYMENT, seq: 1, head: hashOf(first) as Checkpoint['head'], evidenceSeq: 1, evidenceHead: hashOf(first) as Checkpoint['head'], policyHash: POLICY_HASH, setting: SETTING, ts: pushes, prev: top === null ? null : checkpointDigest(top) });
    };
    await expect(anchor.extend(context)).rejects.toThrow(checkpointStoreKeepsChanging(MAX_STARTUP_CONFLICTS));
    expect(checkpointStoreKeepsChanging(MAX_STARTUP_CONFLICTS)).toContain('changed 3 times');
    expect(store.log.filter((l) => l === 'latest')).toHaveLength(1 + MAX_STARTUP_CONFLICTS);

    // Went back: the conflict's read answers an empty store.
    const back = memoryCheckpointStore();
    const wentBack = await anchorOver(back);
    wentBack.anchor.verify({ status: 'empty', headSeq: 0, evidenceSeq: 0 });
    back.beforeAppend = () => void back.held.push({ v: 0, deployment: DEPLOYMENT, seq: 1, head: H('01'), evidenceSeq: 1, evidenceHead: H('01'), policyHash: POLICY_HASH, setting: SETTING, ts: 0, prev: null });
    back.beforeLatest = () => void back.held.splice(0);
    await expect(wentBack.anchor.extend(wentBack.context)).rejects.toThrow(checkpointStoreWentBack(0, 0));

    // Diverging after a conflict: another writer's checkpoint for a record this journal doesn't hold.
    const other = memoryCheckpointStore();
    other.beforeAppend = () => {
      if (other.held.length === 0) other.held.push({ v: 0, deployment: DEPLOYMENT, seq: 1, head: H('42'), evidenceSeq: 1, evidenceHead: H('42'), policyHash: POLICY_HASH, setting: SETTING, ts: 0, prev: null });
    };
    const diverging = await anchorOver(other);
    diverging.anchor.verify({ status: 'empty', headSeq: 0, evidenceSeq: 0 });
    await expect(diverging.anchor.extend(diverging.context)).rejects.toThrow('the journal was rewritten after the store anchored it');

    const failing: CheckpointStore = { location: 'local', destination: 'test:location-1670', latest: async () => null, append: async () => ({ ok: false }) as never };
    const failed = await anchorOver(failing);
    failed.anchor.verify({ status: 'empty', headSeq: 0, evidenceSeq: 0 });
    await expect(failed.anchor.extend(failed.context)).rejects.toThrow(checkpointAppendFailed(1, 'it answered an object'));
    const throwing: CheckpointStore = { location: 'local', destination: 'test:location-1674', latest: async () => null, append: async () => Promise.reject('nope') };
    const thrown = await anchorOver(throwing);
    thrown.anchor.verify({ status: 'empty', headSeq: 0, evidenceSeq: 0 });
    await expect(thrown.anchor.extend(thrown.context)).rejects.toThrow(checkpointAppendFailed(1, 'the string "nope"'));
    // An append that never answers: the timeout (through an injected timer) refuses.
    let appendSignal: AbortSignal | undefined;
    const silent: CheckpointStore = { location: 'remote', destination: 'test:location-1680', latest: async () => null, append: (_cp, s) => ((appendSignal = s), new Promise(() => undefined)) };
    const timers: number[] = [];
    const quiet = new StartupAnchor({ store: silent, deployment: DEPLOYMENT, declared: true, timer: (ms, fire) => (timers.push(ms), setImmediate(fire), () => undefined) }, null);
    quiet.verify({ status: 'empty', headSeq: 0, evidenceSeq: 0 });
    for (const r of b.batches.flatMap((x) => x.records)) quiet.observe(r);
    await expect(quiet.extend(context)).rejects.toThrow(checkpointAppendFailed(1, 'no answer within 10 s'));
    expect(timers).toEqual([CHECKPOINT_READ_TIMEOUT_MS]);
    expect(appendSignal?.aborted).toBe(true);
  });

  it('appends every checkpoint record after the latest, each naming the one before; the confirmation writes its record first', async () => {
    const store = memoryCheckpointStore();
    const { anchor, context, b } = await anchorOver(store, { declared: false });
    expect(anchor.latest).toBeNull();
    anchor.verify({ status: 'clean', headSeq: 4, evidenceSeq: 3 });
    expect(await anchor.extend(context)).toBe(store.held[1]);
    expect(store.held.map((c) => [c.seq, c.setting.contentKeyId])).toEqual([[1, 'c1'], [4, 'c2']]);
    expect(anchor.appended).toEqual({ count: 2, lastSeq: 4 });
    expect(b.chain.headSeq).toBe(4);

    const puts: Record<string, unknown>[] = [];
    const confirmed = await anchorOver(memoryCheckpointStore(), { declared: true });
    const confirm = new StartupAnchor({ store: memoryCheckpointStore(), deployment: DEPLOYMENT, declared: true, enableAtSeq: 4 }, null);
    for (const r of confirmed.b.batches.flatMap((x) => x.records)) confirm.observe(r);
    confirm.verify({ status: 'clean', headSeq: 4, evidenceSeq: 3 });
    await confirm.extend({ ...confirmed.context, commit: async (put) => (puts.push(put), { ok: true }) });
    // 20-04: and it clears the last known anchor, which named the store this empty one replaced.
    expect(puts).toEqual([{ [CHECKPOINTS_ENABLED_KEY]: { v: 0, seq: 4, evidenceSeq: 3, ts: 5 }, [ANCHOR_KEY]: null }]);
    const refused = new StartupAnchor({ store: memoryCheckpointStore(), deployment: DEPLOYMENT, declared: true, enableAtSeq: 4 }, null);
    refused.verify({ status: 'clean', headSeq: 4, evidenceSeq: 3 });
    await expect(refused.extend({ ...confirmed.context, commit: async () => ({ ok: false }) })).rejects.toThrow('the journal refused the checkpoints-enabled record');
  });
});

// ─── Several copies: the checkpoint store goes with the drain duty (19-12; review I-9, I-10) ────

describe('I-10: a remote checkpoint store takes appends only from the drain duty\'s current holder', () => {
  it("I-10: before each append to a remote store the duty's fence is read fresh; a copy whose epoch was overtaken appends nothing", async () => {
    const dutyRecord = dutyKey('drain');
    const appended: number[] = [];
    const remote: CheckpointStore = { location: 'remote', destination: 'test:location-1720', latest: async () => null, append: async (cp) => (appended.push(cp.seq), { ok: true }) };
    const local: CheckpointStore = { ...remote, location: 'local' };
    const versions = new Map<string, number>([[dutyRecord, 5]]);
    const freshReads: string[] = [];
    const journal = {
      get: async (key: string, opts?: { readonly fresh?: boolean }) => {
        if (opts?.fresh === true) freshReads.push(key);
        const version = versions.get(key);
        return version === undefined ? undefined : { version, value: { v: 0, epoch: version } };
      },
    };
    const duty = { name: 'drain' as const, held: true, lockHeld: false, epoch: 1, takeovers: 0, fence: (): Readonly<Record<string, number>> | null => ({ [dutyRecord]: 5 }) };
    const slot = { drainDuty: duty, store: journal } as unknown as Parameters<typeof fencedCheckpoints>[1];
    const cp = (seq: number) => ({ seq }) as Checkpoint;
    const fenced = fencedCheckpoints(remote, slot);
    // The epoch is this copy's: the append goes ahead (a takeover holder, without the lock, may append to a remote store).
    expect(await fenced.append(cp(1), signal())).toEqual({ ok: true });
    // Another copy took the duty over (a newer epoch record); this one, not knowing yet, appends nothing.
    versions.set(dutyRecord, 6);
    await expect(fenced.append(cp(2), signal())).rejects.toThrow('the drain duty has moved to another copy');
    expect(freshReads).toEqual([dutyRecord, dutyRecord]);
    // A record that is gone, or a fence that is (the duty lost), refuse too.
    versions.delete(dutyRecord);
    await expect(fenced.append(cp(3), signal())).rejects.toThrow('moved to another copy');
    duty.fence = () => null;
    await expect(fenced.append(cp(4), signal())).rejects.toThrow('moved to another copy');
    const { fence: _fence, ...noFence } = duty;
    await expect(fencedCheckpoints(remote, { drainDuty: noFence, store: journal } as unknown as Parameters<typeof fencedCheckpoints>[1]).append(cp(4), signal())).rejects.toThrow('moved to another copy');
    expect(appended).toEqual([1]);
    // Its refusals were tracked until they settled, like any append.
    expect((slot as { checkpointAppends?: Set<unknown> }).checkpointAppends?.size).toBe(0);
    // A local store is fenced by the duty's lock instead: no journal read.
    duty.fence = () => ({ [dutyRecord]: 5 });
    duty.lockHeld = true;
    const reads = freshReads.length;
    expect(await fencedCheckpoints(local, slot).append(cp(5), signal())).toEqual({ ok: true });
    expect(freshReads).toHaveLength(reads);
    // Without a journal store (a bare slot, tests) the fence isn't read either.
    const bare = { drainDuty: duty } as unknown as Parameters<typeof fencedCheckpoints>[1];
    expect(await fencedCheckpoints(remote, bare).append(cp(6), signal())).toEqual({ ok: true });
    expect(appended).toEqual([1, 5, 6]);
    expect(freshReads).toHaveLength(reads);
  });
});

describe("I-9: startup's extend, under the drain duty's lock, keeps the duty's heartbeat", () => {
  it('I-9: the heartbeat is written when the lock is taken and every heartbeat while the extend runs, never set back; then it stops', async () => {
    const store = memoryCheckpointStore();
    let reached!: () => void;
    const extending = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    // Startup's extend appends the first checkpoint: a slow store (a remote one) holds it there.
    store.beforeAppend = () => {
      reached();
      return held;
    };
    const touches: (readonly [string, number])[] = [];
    let wall = 1_000_000;
    const d = await deployment();
    const starting = d.start({
      evidence: { sink: anchoredSink(store) },
      journal: { duties: { timers: false, heartbeatMs: 5, wallNow: () => wall, heartbeat: { touch: (path, ms) => void touches.push([path, ms]), mtimeMs: async () => null } } },
    });
    await extending;
    const drainBeat = heartbeatFile(d.journalDir, 'drain');
    expect(touches).toContainEqual([drainBeat, 1_000_000]);
    wall = 1_000_100;
    await vi.waitFor(() => expect(touches).toContainEqual([drainBeat, 1_000_100]), { timeout: 5_000, interval: 5 });
    release();
    const started = await starting;
    expect(store.held).toHaveLength(1);
    // The duties claimed the drain duty after the extend (their first round, no timers here); then nothing beats.
    expect(started.journal!.duties()!.held('drain')).toBe(true);
    const count = touches.length;
    wall = 1_000_200;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(touches).toHaveLength(count);
    expect(touches.filter(([, ms]) => ms === 0)).toEqual([]);
  });

  it('I-9: no lock, no heartbeat; a failed write is ignored; the timer stops before the lock is released, also when the extend fails', async () => {
    const events: string[] = [];
    let busy = false;
    const locks = {
      tryExclusive: (name: string) => (events.push(`try ${name}`), !busy),
      release: (name: string) => void events.push(`release ${name}`),
    };
    let wall = 7;
    let fail: 'throw' | 'reject' | undefined;
    const io = {
      touch: (path: string, ms: number): void | Promise<void> => {
        events.push(`touch ${path} ${ms}`);
        if (fail === 'throw') throw new Error('EACCES');
        if (fail === 'reject') return Promise.reject(new Error('EACCES'));
      },
    };
    const heartbeat = { path: 'drain.hb', io, wallNow: () => wall, everyMs: 2 };
    const latest = { seq: 1 } as Checkpoint;
    // No checkpoint store: nothing to extend, no lock.
    expect(await extendAsDrainHolder(locks, undefined, async () => latest, heartbeat)).toBeUndefined();
    expect(events).toEqual([]);
    // Another copy holds the drain duty: this one notes the latest it read, and writes no heartbeat.
    busy = true;
    expect(await extendAsDrainHolder(locks, { latest }, async () => Promise.reject(new Error('never')), heartbeat)).toBe(latest);
    expect(events).toEqual(['try duty-drain']);
    busy = false;
    events.length = 0;
    // A slow extend: the heartbeat at once, then every heartbeat, until it settles; then the lock goes, and nothing beats.
    let finish!: (cp: Checkpoint) => void;
    const extending = extendAsDrainHolder(locks, { latest }, () => new Promise<Checkpoint>((resolve) => (finish = resolve)), heartbeat);
    expect(events).toEqual(['try duty-drain', 'touch drain.hb 7']);
    wall = 8;
    await vi.waitFor(() => expect(events.filter((e) => e === 'touch drain.hb 8').length).toBeGreaterThan(1), { timeout: 5_000, interval: 1 });
    const extended = { seq: 2 } as Checkpoint;
    finish(extended);
    expect(await extending).toBe(extended);
    expect(events.at(-1)).toBe('release duty-drain');
    const settled = events.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toHaveLength(settled);
    // Writes that throw or reject are ignored; an extend that fails still stops the timer and releases the lock.
    for (const failure of ['throw', 'reject'] as const) {
      fail = failure;
      events.length = 0;
      let refuse!: (error: Error) => void;
      const failing = extendAsDrainHolder(locks, { latest }, () => new Promise<Checkpoint>((_, reject) => (refuse = reject)), heartbeat);
      await vi.waitFor(() => expect(events.filter((e) => e.startsWith('touch')).length).toBeGreaterThan(1), { timeout: 5_000, interval: 1 });
      refuse(new Error('the store refused'));
      await expect(failing).rejects.toThrow('the store refused');
      expect(events.at(-1)).toBe('release duty-drain');
      const after = events.length;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(events).toHaveLength(after);
    }
  });
});
