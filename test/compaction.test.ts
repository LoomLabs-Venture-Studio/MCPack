/**
 * Compaction, the kept file and `alarm_gap`, record sizes (plan 19-15, Task
 * 1): CP-1, CP-2, CP-3, FU-08, T-C4 (d), RA-9 and RA-13 in full, FL-2's
 * snapshot bound, RD-9. In process, deterministic: the gate's time is an
 * injected clock, the compaction duty is ticked by the test, the checkpoint
 * store is a reference compare-and-append store. T-M4 is
 * `test/multi-copy/compaction.multi.ts`; T-S1 is `test/harness/journal-soak.ts`.
 * I-1 (the duty review, 2026-12-10: the kept file is deleted only by the
 * compaction it belongs to) is here too; its multi-process form (T3b) is
 * `test/multi-copy/compaction-kept.multi.ts`.
 */
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, linkSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { holdStatement, jsonDigest, statementDigestOf } from '../src/approvals/statement.js';
import { canonicalise } from '../src/canonical.js';
import { createHoldEventDelivery } from '../src/events/delivery.js';
import { SealCounter, SealLimitError, sealCounterKey } from '../src/crypto/seal.js';
import { appendVerdict, checkpointDigest, readStartupAnchor } from '../src/evidence/checkpoint.js';
import type { Checkpoint, CheckpointStore } from '../src/evidence/sink.js';
import { holdKeyOf, requestKeyOf, stateSealCounterStore } from '../src/holds/hold-store.js';
import { CARRIED_KEY, JournalChain, JournalChainError, prepareRecord } from '../src/journal/chain.js';
import { batchChecksum } from '../src/journal/checksum.js';
import { createFileDurably } from '../src/journal/dir.js';
import { JournalWriter } from '../src/journal/writer.js';
import type { WriteLock } from '../src/journal/wait.js';
import { faultFs, sysError } from './support/fault-fs.js';
import { testRing, textOf } from './support/counting-upstream.js';
import { firstCheckpoint, stateRecord } from './support/journal-builder.js';
import {
  buildSnapshot,
  carriedIds,
  checkBeforeJournal,
  COMPACT_AT_BYTES,
  compactionDue,
  COMPACTED_AGAIN_LINE,
  compactionFailedLine,
  compactionLowDiskLine,
  COMPACTION_INTERVAL_MS,
  COMPACTION_KEY,
  createCompactionDuty,
  draftSnapshot,
  FAILED_WARNING_MS,
  KEPT_FILE,
  keptFileDeadline,
  keptFileUnreadableMessage,
  keptFileNotDeletedLine,
  LOW_DISK_WARNING_MS,
  keptFileRefusal,
  keptPastDeadlineLine,
  prepareState,
  RAW_DATA_DEADLINE_MS,
  readCompactionRecord,
  readRetiredRecord,
  readWritersRecord,
  SEALED_DATA_COMPACTION_MS,
  sealSnapshot,
  SIZE_TRIGGER,
  stateFits,
  SNAPSHOT_TEMP_FILE,
  switchStateTags,
  WRITERS_KEY,
  WritersTally,
} from '../src/journal/compaction.js';
import type { CompactingStore, CompactionDuty, CompactionStatus, CompactOptions, CompactOutcome, SizeTrigger } from '../src/journal/compaction.js';
import { dutyKey } from '../src/journal/duties.js';
import type { DutyHandle } from '../src/journal/duties.js';
import { createFileStateStore, JOURNAL_FILE } from '../src/journal/file-store.js';
import type { FileStateStore } from '../src/journal/file-store.js';
import { createFileOps, JournalFailedError } from '../src/journal/fileops.js';
import { inspectJournal } from '../src/journal/recover.js';
import { runStartupSwitch } from '../src/journal/switch.js';
import type { JournalRecord } from '../src/journal/format.js';
import { createRecordSizes, NEAR_CAP_BYTES, NEAR_CAP_MIN_SAMPLES, nearCapWarning } from '../src/journal/sizes.js';
import { requesterOf, userAdmissionKeyOf } from '../src/plans/plan-store.js';
import { WATCH_USER_ADMISSION_PREFIX } from '../src/plans/admission.js';
import type { UserAdmission } from '../src/plans/admission.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { createGateClock } from '../src/state/memory-store.js';
import { buildClockEvidence, buildGateEvidence, evidenceKey } from '../src/state/records.js';
import type { HashSetting } from '../src/state/store.js';
import { ALICE, BOB, journalBytes, journalHome, json, key, memoryLocks, OPS, RULEBOOK as GATE_RULEBOOK, ring, startGate, T0 } from './support/journal-gate.js';
import type { GateKeys, JournalHome } from './support/journal-gate.js';

const homes: JournalHome[] = [];
afterAll(async () => {
  for (const home of homes) await rm(home.root, { recursive: true, force: true });
});

async function home(): Promise<JournalHome> {
  const h = await journalHome('mcpack-cp15-');
  homes.push(h);
  return h;
}

const SETTING: HashSetting = Object.freeze({ alg: 'sha384', contentKeyId: 'k1', principalKeyId: 'p1' });
const POLICY = `sha384:${'4b'.repeat(48)}` as const;
const tag = (id = 'k1', fill = '7e') => `hmac-sha384:${id}:${fill.repeat(48)}`;
const DEPLOYMENT = 'cp15';

/** A store over `h`, with its own in-process locks and the home's clock. */
function storeOf(h: JournalHome, extra: Partial<Parameters<typeof createFileStateStore>[0]> = {}): FileStateStore {
  return createFileStateStore({
    dir: h.dir,
    fileOps: createFileOps(),
    locks: memoryLocks(),
    clock: createGateClock({ wall: () => h.clock.t }),
    setting: SETTING,
    identity: { generation: 1, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode: 'enforce' },
    policyHash: POLICY,
    idleFlushMs: 1,
    // No test here is about the 2 s default: they only write to make the file grow.
    durableWaitTimeoutMs: 30_000,
    log: (line) => h.logs.push(line),
    ...extra,
  });
}

/** A reference checkpoint store (compare-and-append, as 19-13's): `down` makes it unreachable. */
function checkpointStore(): CheckpointStore & { held: Checkpoint[]; down: boolean } {
  const s = {
    location: 'remote' as const,
    destination: 'test:compaction',
    held: [] as Checkpoint[],
    down: false,
    async latest() {
      if (s.down) throw new Error('down');
      return s.held[s.held.length - 1] ?? null;
    },
    async append(cp: Checkpoint) {
      if (s.down) throw new Error('down');
      const verdict = appendVerdict(s.held[s.held.length - 1] ?? null, cp);
      if (verdict === 'append') s.held.push(cp);
      return verdict === 'conflict' ? ({ ok: false, conflict: true } as never) : ({ ok: true } as never);
    },
  };
  return s;
}

/** The sink acknowledged every evidence record (19-09's position), as the drain would record it. */
async function sinkAcked(store: FileStateStore): Promise<void> {
  // A durable commit first: whatever is queued before it (a settlement's durable: false records) reaches the disk.
  expect(await store.commit({ put: { 'test/flushed': Date.now() } })).toEqual({ ok: true });
  const records = await store.readAfter(0, { limit: 1_000_000 });
  let evidenceSeq = 0;
  let seq = 0;
  for (const r of records) {
    if (r.kind === 'evidence') {
      evidenceSeq = r.record.evidenceSeq;
      seq = r.record.seq;
    }
  }
  const current = await store.get('mcpack/sink');
  expect(await store.commit({ expect: { 'mcpack/sink': current?.version ?? 0 }, put: { 'mcpack/sink': { v: 0, evidenceSeq, seq } } })).toEqual({ ok: true });
}

const handle = (): DutyHandle => ({ fence: () => ({}) }) as unknown as DutyHandle;

function dutyOf(
  store: FileStateStore,
  h: JournalHome,
  cps?: CheckpointStore,
  subscribers: readonly string[] = [],
  sizeTrigger?: SizeTrigger,
): CompactionDuty {
  const duty = createCompactionDuty({
    store,
    ...(cps === undefined ? {} : { checkpoints: cps }),
    ...(sizeTrigger === undefined ? {} : { sizeTrigger }),
    deployment: DEPLOYMENT,
    subscribers: () => subscribers,
    gateNow: () => store.clock.now(),
    policyHash: POLICY,
    timers: false,
    log: (line) => h.logs.push(line),
  });
  duty.start(handle());
  return duty;
}

const keptPath = (h: JournalHome) => join(h.dir, KEPT_FILE);

/** A day passed, so the daily trigger is due. */
const dayLater = (h: JournalHome) => {
  h.clock.t += COMPACTION_INTERVAL_MS;
};

/** Some state, events and evidence in the journal. */
async function fill(store: FileStateStore): Promise<void> {
  const put = (p: Record<string, unknown>) => store.commit({ put: p });
  expect(await put({ 'plan/a': { v: 1, id: 'pln_a', status: 'approved' }, 'plan/b': { v: 1, id: 'pln_b', status: 'closed' } })).toEqual({ ok: true });
  expect(await put({ 'plan/c': { v: 1, id: 'pln_c', status: 'closed' } })).toEqual({ ok: true });
  expect(await put({ [`hold/${'d1'.repeat(8)}`]: { v: 1, kind: 'call', status: 'uncertain', planId: 'pln_c', contentHash: tag(), statementDigest: `sha384:${'5'.repeat(96)}` } })).toEqual({ ok: true });
  expect(await put({ [`rolling/${tag()}`]: { v: 1, buckets: [[T0, 1, 0]], windowSeconds: 86_400 } })).toEqual({ ok: true });
  for (const n of [1, 2, 3]) {
    const event = { v: 0, seq: 0, eventId: `evt_${n}`, type: 'hold.created', holdId: `hold_${n}`, kind: 'call', status: 'pending', approverRole: 'finance', at: T0 };
    expect(await put({ [`outbox/evt_${n}`]: event })).toEqual({ ok: true });
  }
  const clockRecord = buildClockEvidence({ clock: { event: 'raised', wall: T0, highWater: T0 + 6_000, stepMs: 6_000 }, policyHash: POLICY });
  expect(await put({ [evidenceKey(clockRecord)]: clockRecord })).toEqual({ ok: true });
  expect(await put({ k: 1 })).toEqual({ ok: true });
  expect(await put({ k: 2 })).toEqual({ ok: true });
}

async function versions(store: FileStateStore, prefix = ''): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for await (const [k, v] of store.scan(prefix)) if (!k.startsWith('evidence/') && !k.startsWith('outbox/')) out[k] = v.version;
  return out;
}

// ─── CP-1 ────────────────────────────────────────────────────────────────────

describe('compaction: the snapshot', () => {
  it('CP-1: after compaction every state key and its version are unchanged; closed plans and acknowledged events are gone; both chains continue (snapshot links to the replaced head)', async () => {
    const h = await home();
    const store = storeOf(h);
    await store.open();
    await fill(store);
    // Subscriber `w` acknowledged the first two events; `x` all three. Only `w` is configured: evt_3 stays.
    expect(await store.commit({ put: { 'outbox-cursor/w': { v: 1, seq: 0 }, 'outbox-cursor/x': { v: 1, seq: 0 } } })).toEqual({ ok: true });
    const events = (await store.readAfter(0, { limit: 10_000 })).filter((r) => r.kind === 'event');
    const [e1, e2] = events.map((r) => (r.kind === 'event' ? r.seq : 0));
    const w = await store.get('outbox-cursor/w');
    expect(await store.commit({ expect: { 'outbox-cursor/w': w!.version }, put: { 'outbox-cursor/w': { v: 1, seq: e2 } } })).toEqual({ ok: true });
    await sinkAcked(store);
    const before = await versions(store);
    const head = await inspectJournal(join(h.dir, JOURNAL_FILE), createFileOps());

    dayLater(h);
    const duty = dutyOf(store, h, undefined, ['w']);
    await duty.tick();
    expect(store.journalMetrics()).toMatchObject({ compactions: 1, keptFile: false });
    // Nothing waited for (no checkpoint store, the sink has everything): the kept file went at once.
    expect(existsSync(keptPath(h))).toBe(false);
    expect(existsSync(join(h.dir, SNAPSHOT_TEMP_FILE))).toBe(false);

    const after = await versions(store);
    const changed = ['outbox-cursor/w', 'outbox-cursor/x', COMPACTION_KEY, WRITERS_KEY];
    for (const [k, v] of Object.entries(before)) {
      if (k === 'plan/b') continue;
      if (!changed.includes(k)) expect([k, after[k]]).toEqual([k, v]);
    }
    // The closed plan nobody refers to is gone; the one a dead letter names stays (RT-15).
    expect(await store.get('plan/b')).toBeUndefined();
    expect((await store.get('plan/c'))?.value).toMatchObject({ status: 'closed' });
    // Acknowledged events dropped; the rest restated, positions remapped into the new numbering.
    const kept = (await store.readAfter(0, { limit: 10_000 })).filter((r) => r.kind === 'event');
    expect(kept.map((r) => (r.kind === 'event' ? (r.event as unknown as { eventId: string }).eventId : ''))).toEqual(['evt_3']);
    expect((await store.get<{ seq: number }>('outbox-cursor/w'))!.value.seq).toBeLessThan(kept[0]!.kind === 'event' ? kept[0]!.seq : 0);
    expect(e1).toBeLessThan(e2!);

    // Both chains continue: the restatement links to the replaced head.
    const now = await inspectJournal(join(h.dir, JOURNAL_FILE), createFileOps(), {
      onBatch: (b) => {
        const first = b.records[0]!;
        if (b.header.firstSeq === head.headSeq + 1) {
          expect(first.kind === 'evidence' && first.record).toMatchObject({ phase: 'checkpoint', reason: 'restatement', prev: head.head, evidencePrev: head.evidenceHead, evidenceSeq: head.evidenceSeq + 1 });
        }
      },
    });
    expect(now.damage).toBeNull();
    expect(now.history[0]).toMatchObject({ fromSeq: head.headSeq + 1, reason: 'restatement' });
    const compaction = readCompactionRecord((await store.get(COMPACTION_KEY))!.value)!;
    expect(compaction).toMatchObject({ restatementSeq: head.headSeq + 1, kept: null });
    expect(readWritersRecord((await store.get(WRITERS_KEY))!.value)).toMatchObject({ maxWriter: 1, generation: 1 });

    // Writes go on, and a restart reads the snapshot: same state, same generation check, the next writer number.
    expect(await store.commit({ put: { k: 3 } })).toEqual({ ok: true });
    await store.close();
    const again = storeOf(h);
    const report = await again.open();
    expect(report.epoch).toBe(2);
    expect((await again.get('k'))?.value).toBe(3);
    expect((await again.get('plan/c'))?.value).toMatchObject({ status: 'closed' });
    await again.close();
    // A lower generation still refuses after compaction dropped every writer record.
    const lower = storeOf(h, { identity: { generation: 0, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode: 'enforce' } });
    await expect(lower.open()).rejects.toThrow(/generation is 0, but the journal's is 1/);
  });

  it('21A-02: the compaction output, the snapshot and the batches written after it are journal format 3, over a journal of format-1 batches too', async () => {
    const h = await home();
    const store = storeOf(h);
    await store.open();
    await fill(store);
    await sinkAcked(store);
    await store.close();
    // The journal as Phase 20 left it: every batch format 1 (only the header's version number differs).
    const path = join(h.dir, JOURNAL_FILE);
    const formatsOf = (): number[] => {
      const raw = readFileSync(path);
      const out: number[] = [];
      for (let at = 0; at < raw.length; at += 44 + raw.readUInt32LE(at + 24)) out.push(raw.readUInt16LE(at + 4));
      return out;
    };
    const raw = readFileSync(path);
    const phase20 = Buffer.from(raw);
    for (let at = 0; at < phase20.length; at += 44 + phase20.readUInt32LE(at + 24)) {
      phase20.writeUInt16LE(1, at + 4);
      phase20.writeUInt32LE(batchChecksum(phase20.subarray(at, at + 40)), at + 40);
    }
    writeFileSync(path, phase20);
    expect(new Set(formatsOf())).toEqual(new Set([1]));
    const store2 = storeOf(h);
    await store2.open();
    expect(await store2.commit({ put: { k: 5 } })).toEqual({ ok: true });
    expect(new Set(formatsOf())).toEqual(new Set([1, 3]));
    dayLater(h);
    const duty = dutyOf(store2, h);
    await duty.tick();
    expect(store2.journalMetrics()).toMatchObject({ compactions: 1 });
    // The snapshot replaced every batch: all format 3.
    expect(new Set(formatsOf())).toEqual(new Set([3]));
    expect(await store2.commit({ put: { k: 6 } })).toEqual({ ok: true });
    expect(new Set(formatsOf())).toEqual(new Set([3]));
    await store2.close();
    expect((await inspectJournal(path, createFileOps())).damage).toBeNull();
  });

  it('CP-1: the snapshot is a pure function of the state and its recorded parameters (rebuilt the same), split into batches within the limits', () => {
    const head = { seq: 41, hash: `sha384:${'a'.repeat(96)}` as const, evidenceSeq: 9, evidenceHash: `sha384:${'c'.repeat(96)}` as const };
    const state = new Map<string, unknown>();
    // About 6 MiB of state: more than one batch.
    for (let i = 0; i < 600; i += 1) state.set(`big/${String(i).padStart(4, '0')}`, { blob: 'x'.repeat(10_000) });
    state.set(CARRIED_KEY, { v: 0, items: { 'hold/gone': SETTING, 'big/0001': SETTING } });
    const params = { head, setting: SETTING, at: T0, policyHash: POLICY, decisionId: 'cp_x', eventsFloor: 0, kept: null };
    const view = { state, events: [], writers: { v: 0 as const, maxWriter: 3, generation: 2, fingerprint: 'f' } };
    const a = buildSnapshot(view, params);
    const b = buildSnapshot(view, params);
    expect(canonicalise(a.records)).toBe(canonicalise(b.records));
    // The carried list keeps only items still in the state view.
    const carried = a.records.find((r) => r.kind === 'state' && r.key === CARRIED_KEY);
    expect(carried?.kind === 'state' && carriedIds(carried.value)).toEqual(new Set(['big/0001']));
    const sealed = sealSnapshot(a.records, head, SETTING, T0, 1);
    expect(sealed.batches.length).toBeGreaterThan(1);
    expect(sealed.batches.every((x) => x.bytes.length <= 4 * 1024 * 1024 + 44)).toBe(true);
    expect(sealed.chain.headSeq).toBe(head.seq + a.records.length);
    expect(a.compaction.throughSeq).toBe(sealed.chain.headSeq);
  });
});

// ─── CP-2 ────────────────────────────────────────────────────────────────────

describe('compaction: the kept file', () => {
  it('CP-2: the kept file is deleted on the restatement\'s acknowledgement, or at once without checkpoints; after a crash between the two names, startup removes the extra name', async () => {
    const h = await home();
    const cps = checkpointStore();
    const store = storeOf(h);
    await store.open();
    await fill(store);
    await sinkAcked(store);
    dayLater(h);
    const duty = dutyOf(store, h, cps);
    await duty.tick();
    // With checkpoints, the kept file waits for one at or after the restatement.
    expect(existsSync(keptPath(h))).toBe(true);
    expect(store.journalMetrics().keptFile).toBe(true);
    const restatement = readCompactionRecord((await store.get(COMPACTION_KEY))!.value)!.restatementSeq;
    await duty.tick();
    expect(existsSync(keptPath(h))).toBe(true);
    // The store acknowledges a checkpoint at the restatement; the sink has the restatement too.
    await sinkAcked(store);
    const records = await store.readAfter(restatement - 1, { limit: 1 });
    const r = records[0]!;
    if (r.kind !== 'evidence') throw new Error('no restatement');
    cps.held.push({ v: 0, deployment: DEPLOYMENT, seq: r.record.seq, head: r.record.hash, evidenceSeq: r.record.evidenceSeq, evidenceHead: r.record.hash, policyHash: POLICY, setting: SETTING, ts: T0, prev: null } as unknown as Checkpoint);
    const replaced = readFileSync(keptPath(h));
    await duty.tick();
    expect(existsSync(keptPath(h))).toBe(false);
    expect(readCompactionRecord((await store.get(COMPACTION_KEY))!.value)!.kept).toBeNull();
    await store.close();

    // A crash between compaction's link and its rename: two names on one file; startup removes the extra one.
    linkSync(join(h.dir, JOURNAL_FILE), keptPath(h));
    writeFileSync(join(h.dir, SNAPSHOT_TEMP_FILE), 'half a snapshot');
    const again = storeOf(h);
    await again.open();
    expect(existsSync(keptPath(h))).toBe(false);
    expect(existsSync(join(h.dir, SNAPSHOT_TEMP_FILE))).toBe(false);
    expect((await again.get('k'))?.value).toBe(2);
    await again.close();
    // A kept file no record waits for (a crash after its record was cleared) is removed at startup too.
    writeFileSync(keptPath(h), replaced);
    const third = storeOf(h);
    await third.open();
    expect(existsSync(keptPath(h))).toBe(false);
    await third.close();
    expect(h.logs).toEqual([]);
  });

  it('CP-2: the drain reads evidence the sink hasn\'t acknowledged from the kept file, and the kept file stays until the sink has it', async () => {
    const h = await home();
    const store = storeOf(h);
    await store.open();
    await fill(store);
    // Nothing acknowledged: the kept file must wait, even without checkpoints.
    dayLater(h);
    const duty = dutyOf(store, h);
    await duty.tick();
    expect(existsSync(keptPath(h))).toBe(true);
    const all = await store.readAfter(0, { limit: 10_000 });
    const evidence = all.filter((x) => x.kind === 'evidence').map((x) => (x.kind === 'evidence' ? x.record.evidenceSeq : 0));
    // Contiguous from 1: the kept file's evidence, then the snapshot's restatement.
    expect(evidence).toEqual(evidence.map((_, i) => i + 1));
    await duty.tick();
    expect(existsSync(keptPath(h))).toBe(true);
    await sinkAcked(store);
    await duty.tick();
    expect(existsSync(keptPath(h))).toBe(false);
    // Past the kept file, readAfter starts at the snapshot.
    expect((await store.readAfter(0, { limit: 1 }))[0]).toMatchObject({ kind: 'evidence', record: { reason: 'restatement' } });
    await store.close();
  });
});

// ─── I-1: the kept file is deleted only by the compaction it belongs to ─────────

/** A promise and its resolver. */
function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/**
 * The compaction duty of copy A over `store`, which stalls after its settle commit, right before it deletes the kept
 * file (a SIGSTOP, a cgroup freeze): `reached` resolves there, and the deletion goes on once `resume` is called.
 * `results` has what each deletion resolved with.
 */
function stalledDuty(store: FileStateStore, h: JournalHome, cps?: CheckpointStore) {
  const reached = deferred();
  const resumed = deferred();
  const results: boolean[] = [];
  const stalling: CompactingStore = {
    get: (k, o) => store.get(k, o),
    commit: (b) => store.commit(b),
    catchUp: () => store.catchUp(),
    compactionStatus: () => store.compactionStatus(),
    compact: (o) => store.compact(o),
    freeBytes: () => store.freeBytes(),
    async deleteKeptFile(expectedRestatementSeq) {
      reached.resolve();
      await resumed.promise;
      const deleted = await store.deleteKeptFile(expectedRestatementSeq);
      results.push(deleted);
      return deleted;
    },
  };
  const duty = createCompactionDuty({
    store: stalling,
    ...(cps === undefined ? {} : { checkpoints: cps }),
    deployment: DEPLOYMENT,
    subscribers: () => [],
    gateNow: () => store.clock.now(),
    policyHash: POLICY,
    timers: false,
    log: (line) => h.logs.push(line),
  });
  duty.start(handle());
  return { duty, reached: reached.promise, resume: resumed.resolve, results };
}

/** An evidence record committed in `store` that no sink has yet; resolves with its decision ID. */
async function unsentEvidence(store: FileStateStore): Promise<string> {
  const record = buildClockEvidence({ clock: { event: 'raised', wall: T0, highWater: T0 + 7_000, stepMs: 7_000 }, policyHash: POLICY });
  expect(await store.commit({ put: { [evidenceKey(record)]: record } })).toEqual({ ok: true });
  return record.decisionId;
}

/** Whether the drain, reading after the sink's position as `store` does, finds the evidence record `decisionId`. */
async function drainFinds(store: FileStateStore, decisionId: string): Promise<boolean> {
  const position = (await store.get<{ seq: number }>('mcpack/sink'))?.value.seq ?? 0;
  const records = await store.readAfter(position, { limit: 1_000_000 });
  return records.some((r) => r.kind === 'evidence' && (r.record as unknown as { decisionId: string }).decisionId === decisionId);
}

/** The checkpoint store acknowledges a checkpoint at the current compaction's restatement. */
async function anchorRestatement(store: FileStateStore, cps: ReturnType<typeof checkpointStore>): Promise<void> {
  const restatement = readCompactionRecord((await store.get(COMPACTION_KEY))!.value)!.restatementSeq;
  const r = (await store.readAfter(restatement - 1, { limit: 1 }))[0]!;
  if (r.kind !== 'evidence') throw new Error('no restatement');
  cps.held.push({ v: 0, deployment: DEPLOYMENT, seq: r.record.seq, head: r.record.hash, evidenceSeq: r.record.evidenceSeq, evidenceHead: r.record.hash, policyHash: POLICY, setting: SETTING, ts: T0, prev: null } as unknown as Checkpoint);
}

describe('I-1: the kept file is deleted only by the compaction it belongs to', () => {
  it('T3b: a copy that stalls between its settle commit and the deletion leaves alone the kept file a newer compaction made meanwhile; the drain still reads its unsent evidence, a restart verifies it, and that compaction\'s own settle deletes it', async () => {
    const h = await home();
    const cps = checkpointStore();
    const locks = memoryLocks();
    const a = storeOf(h, { locks });
    await a.open();
    const b = storeOf(h, { locks });
    await b.open();
    await fill(a);
    await sinkAcked(a);
    dayLater(h);
    // Copy A compacts; its kept file waits for the checkpoint store.
    const stalled = stalledDuty(a, h, cps);
    await stalled.duty.tick();
    const first = readCompactionRecord((await a.get(COMPACTION_KEY))!.value)!;
    expect(first.kept).not.toBeNull();
    // The sink and the checkpoint store reach the restatement: A settles, commits `kept: null`, and stalls.
    await sinkAcked(a);
    await anchorRestatement(a, cps);
    const settling = stalled.duty.tick();
    await stalled.reached;
    expect(readCompactionRecord((await b.get(COMPACTION_KEY, { fresh: true }))!.value)!.kept).toBeNull();

    // Meanwhile the duty moved to copy B: evidence no sink has yet, then a compaction, so a new kept file holds it.
    const unsent = await unsentEvidence(b);
    expect(await b.compact({ eventsFloor: 0, checkpoints: true, anchoredSeq: cps.held.at(-1)!.seq, fence: {} })).toMatchObject({ done: true, keptFile: true });
    const second = readCompactionRecord((await b.get(COMPACTION_KEY))!.value)!;
    expect(second.restatementSeq).toBeGreaterThan(first.restatementSeq);
    expect(second.kept).not.toBeNull();

    // A resumes: under the write lock it finds a newer compaction, and leaves that compaction's file.
    stalled.resume();
    await settling;
    expect(stalled.results).toEqual([false]);
    expect(existsSync(keptPath(h))).toBe(true);
    expect(await drainFinds(a, unsent)).toBe(true);
    expect(await drainFinds(b, unsent)).toBe(true);
    await a.close();
    await b.close();

    // A restart while the checkpoint store is still behind B's snapshot verifies it from the kept file.
    const again = storeOf(h, { startupCheck: await readStartupAnchor({ store: cps, deployment: DEPLOYMENT, declared: true }) });
    await again.open();
    expect(existsSync(keptPath(h))).toBe(true);
    expect(await drainFinds(again, unsent)).toBe(true);
    // Once the sink and the checkpoint store have it, B's compaction's settle deletes it.
    await sinkAcked(again);
    await anchorRestatement(again, cps);
    await dutyOf(again, h, cps).tick();
    expect(existsSync(keptPath(h))).toBe(false);
    expect(readCompactionRecord((await again.get(COMPACTION_KEY))!.value)!.kept).toBeNull();
    await again.close();
  });

  it('T3b at the raw-data deadline: a copy that stalls between its alarm_gap commit and the deletion leaves alone the kept file a newer compaction made meanwhile', async () => {
    const h = await home();
    const cps = checkpointStore();
    const locks = memoryLocks();
    const a = storeOf(h, { locks });
    await a.open();
    const b = storeOf(h, { locks });
    await b.open();
    await fill(a);
    await sinkAcked(a);
    dayLater(h);
    const stalled = stalledDuty(a, h, cps);
    await stalled.duty.tick();
    const first = readCompactionRecord((await a.get(COMPACTION_KEY))!.value)!;
    expect(first.kept).not.toBeNull();
    // The sink has everything, the checkpoint store is away, and the deadline passes: A writes the alarm_gap and stalls.
    await sinkAcked(a);
    cps.down = true;
    h.clock.t += RAW_DATA_DEADLINE_MS + 1;
    const settling = stalled.duty.tick();
    await stalled.reached;
    const gaps = (await a.readAfter(0, { limit: 10_000 })).filter((r) => r.kind === 'evidence' && r.record.phase === 'alarm_gap');
    expect(gaps).toHaveLength(1);

    // B compacts meanwhile with evidence no sink has: a new kept file.
    const unsent = await unsentEvidence(b);
    expect(await b.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true, keptFile: true });
    expect(readCompactionRecord((await b.get(COMPACTION_KEY))!.value)!.restatementSeq).toBeGreaterThan(first.restatementSeq);

    stalled.resume();
    await settling;
    expect(stalled.results).toEqual([false]);
    expect(existsSync(keptPath(h))).toBe(true);
    expect(await drainFinds(b, unsent)).toBe(true);
    // B's settle, once the sink has it, deletes it.
    await sinkAcked(b);
    await dutyOf(b, h).tick();
    expect(existsSync(keptPath(h))).toBe(false);
    await a.close();
    await b.close();
  });

  it('the kept file is deleted by the settle wherever it runs: in another copy than the compaction, and after a restart', async () => {
    const h = await home();
    const locks = memoryLocks();
    const a = storeOf(h, { locks });
    await a.open();
    const b = storeOf(h, { locks });
    await b.open();
    // A compacts with evidence unsent: a kept file. B holds the duty next, and settles it once the sink has it.
    await fill(a);
    dayLater(h);
    await dutyOf(a, h).tick();
    expect(existsSync(keptPath(h))).toBe(true);
    const dutyB = dutyOf(b, h);
    await dutyB.tick();
    expect(existsSync(keptPath(h))).toBe(true);
    await sinkAcked(b);
    await dutyB.tick();
    expect(existsSync(keptPath(h))).toBe(false);
    // A compacts again; both stop; a restarted copy settles it.
    expect(await a.commit({ put: { k: 3 } })).toEqual({ ok: true });
    await unsentEvidence(a);
    dayLater(h);
    await dutyOf(a, h).tick();
    expect(a.journalMetrics().compactions).toBe(2);
    expect(existsSync(keptPath(h))).toBe(true);
    await a.close();
    await b.close();
    const again = storeOf(h);
    await again.open();
    expect(existsSync(keptPath(h))).toBe(true);
    await sinkAcked(again);
    await dutyOf(again, h).tick();
    expect(existsSync(keptPath(h))).toBe(false);
    await again.close();
  });

  it('the deletion itself: nothing without a compaction, nothing while the record still waits for the file or names another compaction, the file once it names this one done', async () => {
    const h = await home();
    const store = storeOf(h);
    await store.open();
    expect(await store.deleteKeptFile(1)).toBe(false);
    await fill(store);
    const outcome = await store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} });
    expect(outcome).toMatchObject({ done: true, keptFile: true });
    const seq = (outcome as { restatementSeq: number }).restatementSeq;
    // The record still waits for it.
    expect(await store.deleteKeptFile(seq)).toBe(false);
    expect(existsSync(keptPath(h))).toBe(true);
    const found = (await store.get(COMPACTION_KEY))!;
    expect(await store.commit({ expect: { [COMPACTION_KEY]: found.version }, put: { [COMPACTION_KEY]: { ...(found.value as object), kept: null } } })).toEqual({ ok: true });
    // Another compaction's seq.
    expect(await store.deleteKeptFile(seq - 1)).toBe(false);
    expect(await store.deleteKeptFile(seq + 1)).toBe(false);
    expect(existsSync(keptPath(h))).toBe(true);
    expect(await store.deleteKeptFile(seq)).toBe(true);
    expect(existsSync(keptPath(h))).toBe(false);
    expect(await store.deleteKeptFile(seq)).toBe(false);
    await store.close();
  });

  it('with nothing to wait for, the kept file goes before compaction releases the write lock', async () => {
    const h = await home();
    const locks = memoryLocks();
    const fault = faultFs();
    let heldAtUnlink: (string | null)[] | null = null;
    fault.before('unlink', (path) => {
      if (path === keptPath(h)) heldAtUnlink?.push(locks.held('write'));
    });
    const store = storeOf(h, { locks, fileOps: createFileOps(fault.raw) });
    await store.open();
    await fill(store);
    await sinkAcked(store);
    heldAtUnlink = [];
    expect(await store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true, keptFile: false });
    expect(existsSync(keptPath(h))).toBe(false);
    // Compaction's own removal, after the rename, holds the lock.
    expect(heldAtUnlink).toEqual(['exclusive']);
    await store.close();
  });

  it('with nothing to wait for, a copy that stalls at its kept file\'s deletion holds the write lock, so no compaction can make a new kept file under it meanwhile', async () => {
    const h = await home();
    const locks = memoryLocks();
    const fault = faultFs();
    const reached = deferred();
    const resumed = deferred();
    let unlinks: number | null = null;
    fault.before('unlink', async (path) => {
      // The removal of the kept name in A's compaction: its own, after the rename.
      if (path === keptPath(h) && unlinks !== null && ++unlinks === 1) {
        reached.resolve();
        await resumed.promise;
      }
    });
    const a = storeOf(h, { locks, fileOps: createFileOps(fault.raw) });
    await a.open();
    // B's tries of the write lock: one that finds it busy means B waits for A.
    const busy = deferred();
    const bLocks = {
      ...locks,
      tryExclusive(name: Parameters<typeof locks.tryExclusive>[0]) {
        const taken = locks.tryExclusive(name);
        if (!taken && name === 'write') busy.resolve();
        return taken;
      },
    };
    const b = storeOf(h, { locks: bLocks });
    await b.open();
    await fill(a);
    await sinkAcked(a);
    unlinks = 0;
    const compacting = a.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} });
    await reached.promise;
    // B writes evidence no sink has and compacts, making a kept file for it, unless A's stall holds it off.
    let unsent = '';
    const bWork = (async () => {
      unsent = await unsentEvidence(b);
      return b.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} });
    })();
    await Promise.race([bWork, busy.promise]);
    resumed.resolve();
    expect(await compacting).toMatchObject({ done: true, keptFile: false });
    expect(await bWork).toMatchObject({ done: true, keptFile: true });
    expect(existsSync(keptPath(h))).toBe(true);
    expect(await drainFinds(b, unsent)).toBe(true);
    await b.close();
    await a.close();
  });

  it('with nothing to wait for, a kept file that can\'t be deleted is reported and doesn\'t fail the compaction: the copy follows the new file, and the next start deletes it', async () => {
    const h = await home();
    const fault = faultFs();
    let unlinks: number | null = null;
    fault.before('unlink', (path) => {
      if (path === keptPath(h) && unlinks !== null && ++unlinks === 1) throw sysError('EIO', 'unlink');
    });
    const store = storeOf(h, { fileOps: createFileOps(fault.raw) });
    await store.open();
    await fill(store);
    await sinkAcked(store);
    unlinks = 0;
    expect(await store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true, keptFile: false });
    expect(h.logs.filter((line) => line.includes(KEPT_FILE))).toEqual([keptFileNotDeletedLine(sysError('EIO', 'unlink'))]);
    expect(existsSync(keptPath(h))).toBe(true);
    // The view followed the new file (the after-release step ran): the snapshot's counts, the state, the next commit.
    expect(store.journalMetrics()).toMatchObject({ state: 'ok', compactions: 1, keptFile: false });
    expect(store.compactionStatus()).toMatchObject({ recordsSinceSnapshot: 0, snapshotBytes: statSync(join(h.dir, JOURNAL_FILE)).size });
    expect((await store.get('k'))?.value).toBe(2);
    expect(await store.commit({ put: { k: 4 } })).toEqual({ ok: true });
    await store.close();
    const again = storeOf(h);
    await again.open();
    expect(existsSync(keptPath(h))).toBe(false);
    expect((await again.get('k'))?.value).toBe(4);
    await again.close();
  });

  it('a settle whose deletion fails, normally or at the raw-data deadline, logs the same line; the record stays cleared, and the next start deletes the file', async () => {
    for (const atDeadline of [false, true]) {
      const h = await home();
      const cps = checkpointStore();
      const fault = faultFs();
      let failNext = false;
      fault.before('unlink', (path) => {
        if (path !== keptPath(h) || !failNext) return;
        failNext = false;
        throw sysError('EIO', 'unlink');
      });
      const store = storeOf(h, { fileOps: createFileOps(fault.raw) });
      await store.open();
      await fill(store);
      await sinkAcked(store);
      dayLater(h);
      const duty = dutyOf(store, h, cps);
      await duty.tick();
      expect(existsSync(keptPath(h))).toBe(true);
      await sinkAcked(store);
      if (atDeadline) {
        cps.down = true;
        h.clock.t += RAW_DATA_DEADLINE_MS + 1;
      } else {
        await anchorRestatement(store, cps);
      }
      failNext = true;
      await duty.tick();
      expect(h.logs.filter((line) => line.includes(KEPT_FILE))).toEqual([keptFileNotDeletedLine(sysError('EIO', 'unlink'))]);
      expect(readCompactionRecord((await store.get(COMPACTION_KEY))!.value)!.kept).toBeNull();
      expect(existsSync(keptPath(h))).toBe(true);
      await store.close();
      const again = storeOf(h);
      await again.open();
      expect(existsSync(keptPath(h))).toBe(false);
      await again.close();
    }
  });

  it('the line when a kept file nothing waits for can\'t be deleted [DOCUMENTED]: the file, the cause, and when it goes', () => {
    expect(keptFileNotDeletedLine(new Error('EIO: i/o error, unlink'))).toBe(
      "MCPack: warning: compaction couldn't delete its kept file (journal.kept), which nothing waits for (EIO: i/o error, unlink). " +
        'The replaced journal, deleted data included, stays on disk until the next compaction or the next start deletes it.',
    );
    expect(keptFileNotDeletedLine('busy')).toContain('which nothing waits for (busy).');
  });
});

// ─── CP-3 ────────────────────────────────────────────────────────────────────

describe('record sizes', () => {
  it('CP-3: near-cap records raise the warning once, and the records metrics count them; the warning re-arms after the p99 falls back', () => {
    const logs: string[] = [];
    const sizes = createRecordSizes({ log: (line) => logs.push(line) });
    for (let i = 0; i < NEAR_CAP_MIN_SAMPLES; i += 1) sizes.add(1_000);
    expect(logs).toEqual([]);
    for (let i = 0; i < 5; i += 1) sizes.add(NEAR_CAP_BYTES + 100);
    expect(sizes.warning).toBe(true);
    // The p99 of 100 small and 2 near-cap records is near the cap: one line, at the second.
    expect(logs).toEqual([nearCapWarning(NEAR_CAP_BYTES + 100, 2)]);
    expect(logs[0]).toMatch(/^MCPack: warning: journal records are near their size limit: the p99 record is \d+ bytes of 16384 \(\d+%; 2 records past 80% so far\)/);
    expect(nearCapWarning(10_000, 1)).toContain('1 record past 80%');
    expect(sizes.metrics()).toEqual({ sizeP99Bytes: NEAR_CAP_BYTES + 100, nearCap: 5 });
    for (let i = 0; i < 1_024; i += 1) sizes.add(500);
    expect(sizes.warning).toBe(false);
    for (let i = 0; i < 20; i += 1) sizes.add(NEAR_CAP_BYTES + 1);
    expect(logs).toHaveLength(2);
    expect(nearCapWarning(10_000, 2)).toContain('2 records past 80%');
  });

  it('CP-3: the file store reports the records it queued near the cap in metrics().records', async () => {
    const h = await home();
    const store = storeOf(h);
    await store.open();
    for (let i = 0; i < NEAR_CAP_MIN_SAMPLES + 5; i += 1) expect(await store.commit({ put: { [`r${i}`]: 'y'.repeat(14_000) } })).toEqual({ ok: true });
    expect(store.recordMetrics().nearCap).toBe(NEAR_CAP_MIN_SAMPLES + 5);
    expect(store.recordMetrics().sizeP99Bytes).toBeGreaterThan(NEAR_CAP_BYTES);
    expect(h.logs.filter((l) => l.includes('near their size limit'))).toHaveLength(1);
    await store.close();
  });
});

// ─── FU-08 and the triggers ──────────────────────────────────────────────────

describe('compaction: when it runs', () => {
  it('FU-08: a second compaction is refused while a kept file waits, and allowed once it is acknowledged or past its deadline', async () => {
    const h = await home();
    const cps = checkpointStore();
    const store = storeOf(h);
    await store.open();
    await fill(store);
    await sinkAcked(store);
    dayLater(h);
    const duty = dutyOf(store, h, cps);
    await duty.tick();
    expect(store.journalMetrics().compactions).toBe(1);
    // More writes and another day: still no second compaction while the kept file waits.
    expect(await store.commit({ put: { k: 9 } })).toEqual({ ok: true });
    await sinkAcked(store);
    cps.down = true;
    dayLater(h);
    h.clock.t -= 60_000;
    await duty.tick();
    expect(store.journalMetrics().compactions).toBe(1);
    expect(await store.compact({ eventsFloor: 0, checkpoints: true, anchoredSeq: null, fence: {} })).toEqual({ done: false, reason: 'kept_waiting' });
    // Past the deadline, the store still unreachable: the alarm_gap, the kept file deleted, then a compaction is allowed.
    h.clock.t += 120_000;
    await duty.tick();
    expect(existsSync(keptPath(h))).toBe(false);
    const gaps = (await store.readAfter(0, { limit: 10_000 })).filter((r) => r.kind === 'evidence' && r.record.phase === 'alarm_gap');
    expect(gaps).toHaveLength(1);
    expect(gaps[0]!.kind === 'evidence' && (gaps[0]!.record as unknown as { unverifiable: unknown }).unverifiable).toEqual({ fromSeq: 1, throughSeq: expect.any(Number) });
    await sinkAcked(store);
    dayLater(h);
    await duty.tick();
    expect(store.journalMetrics().compactions).toBe(2);
    await store.close();
  });

  it('FU-08: past its deadline, a kept file whose evidence the sink hasn\'t acknowledged stays, with one warning, and nothing compacts', async () => {
    const h = await home();
    const store = storeOf(h);
    await store.open();
    await fill(store);
    dayLater(h);
    const duty = dutyOf(store, h);
    await duty.tick();
    expect(existsSync(keptPath(h))).toBe(true);
    h.clock.t += RAW_DATA_DEADLINE_MS + 1;
    await duty.tick();
    await duty.tick();
    expect(existsSync(keptPath(h))).toBe(true);
    expect(h.logs.filter((l) => l.startsWith('MCPack: warning: compaction\'s kept file'))).toHaveLength(1);
    expect(keptPastDeadlineLine(3, 9)).toContain('through 3 of the 8');
    await store.close();
  });

  it('D-19-27: the triggers (64 MiB, an hour with deleted sealed data, daily) and the raw-data deadline', async () => {
    const at = T0;
    const base = { bytes: 1_000, startedAt: at, snapshotBytes: 0, sealedDeletedAt: null, recordsSinceSnapshot: 10 };
    expect(compactionDue(base, at + 1)).toBeNull();
    // By size (item 5's rule, branch by branch, is below).
    expect(compactionDue({ ...base, bytes: COMPACT_AT_BYTES }, at)).toBe('size');
    expect(compactionDue({ ...base, sealedDeletedAt: at }, at + SEALED_DATA_COMPACTION_MS - 1)).toBeNull();
    expect(compactionDue({ ...base, sealedDeletedAt: at }, at + SEALED_DATA_COMPACTION_MS)).toBe('sealed_data');
    expect(compactionDue(base, at + COMPACTION_INTERVAL_MS)).toBe('daily');
    expect(compactionDue({ ...base, recordsSinceSnapshot: 0 }, at + COMPACTION_INTERVAL_MS)).toBeNull();
    expect(compactionDue({ ...base, startedAt: null }, at)).toBeNull();
    expect(keptFileDeadline(at, null)).toBe(at + RAW_DATA_DEADLINE_MS);
    expect(keptFileDeadline(at, at - 5)).toBe(at - 5 + RAW_DATA_DEADLINE_MS);

    // The store tracks the first deletion of sealed data in its file.
    const h = await home();
    const store = storeOf(h);
    await store.open();
    expect(await store.commit({ put: { 'hold-request/x': 'sealed' } })).toEqual({ ok: true });
    expect(store.compactionStatus().sealedDeletedAt).toBeNull();
    h.clock.t += 1_000;
    expect(await store.commit({ put: { 'hold-request/x': null } })).toEqual({ ok: true });
    expect(store.compactionStatus().sealedDeletedAt).toBe(T0 + 1_000);
    // Not enough free space: no compaction (D9's reserve is never what it uses).
    const tight: CompactingStore = { ...store, catchUp: () => store.catchUp(), get: (k, o) => store.get(k, o), commit: (b) => store.commit(b), compactionStatus: () => store.compactionStatus(), compact: (o) => store.compact(o), deleteKeptFile: (seq) => store.deleteKeptFile(seq), freeBytes: async () => 0 };
    const duty = createCompactionDuty({ store: tight, deployment: DEPLOYMENT, subscribers: () => [], gateNow: () => store.clock.now(), policyHash: POLICY, timers: false });
    duty.start(handle());
    h.clock.t += SEALED_DATA_COMPACTION_MS;
    await duty.tick();
    expect(store.journalMetrics().compactions).toBe(0);
    await duty.stop('stopped');
    expect(duty.held).toBe(false);
    await duty.tick();
    await store.close();
  });

  it('21A-16a: a v: 2 hold\'s holdRulesDigest is tagged as a digest, so a change of hash method reads it by the method it names', () => {
    const digest = `sha384:${'2'.repeat(96)}`;
    const hold = { contentHash: tag(), statementDigest: `sha384:${'1'.repeat(96)}`, holdRulesDigest: digest };
    expect(switchStateTags('hold/x', hold)!.tags).toContainEqual({ field: 'holdRulesDigest', value: digest, purpose: 'digest' });
    const setting = (alg: 'sha384' | 'sha512') => ({ alg, contentKeyId: 'k1', principalKeyId: 'p1' }) as const;
    // Made under sha384, it fits a sha384 setting and not a sha512 one (the record is then carried, as its statement is).
    const withoutOther = { holdRulesDigest: digest };
    expect(stateFits('hold/x', withoutOther, setting('sha384'))).toBe(true);
    expect(stateFits('hold/x', withoutOther, setting('sha512'))).toBe(false);
    // A v: 1 hold has none.
    expect(switchStateTags('hold/x', { contentHash: tag() })!.tags.map((t) => t.field)).toEqual(['contentHash']);
  });

  it('the state tag source names hold content hashes and keyed window names, nothing else', () => {
    expect(switchStateTags('hold/x', { contentHash: tag(), statementDigest: `sha384:${'1'.repeat(96)}` })).toEqual({
      tags: [
        { field: 'contentHash', value: tag(), purpose: 'content' },
        { field: 'statementDigest', value: `sha384:${'1'.repeat(96)}`, purpose: 'digest' },
      ],
      carriedId: 'hold/x',
    });
    expect(switchStateTags('hold/x', 'text')).toBeNull();
    expect(switchStateTags('hold/x', { goal: 'sha384:looks like a tag' })).toBeNull();
    expect(switchStateTags(`rolling/${tag('c1')}`, { v: 1 })).toEqual({ tags: [{ field: 'key', value: tag('c1'), purpose: 'content' }], carriedId: `rolling/${tag('c1')}` });
    expect(switchStateTags('admission/deployment', { v: 1 })).toBeNull();
    expect(switchStateTags(`admission/user/${tag('c1')}`, { holds: [] })).toEqual({ tags: [{ field: 'key', value: tag('c1'), purpose: 'content' }], carriedId: `admission/user/${tag('c1')}` });
    expect(switchStateTags(`rolling/${tag('c1')}`, null)).toBeNull();
    expect(switchStateTags('plan/x', { principalKey: tag('p1') })).toBeNull();
    expect(readRetiredRecord(undefined)).toEqual({ v: 0, content: [], principal: [] });
    expect(readRetiredRecord({ content: ['c1', 3], principal: 'x' })).toEqual({ v: 0, content: ['c1'], principal: [] });
    expect(readCompactionRecord({ v: 0 })).toBeUndefined();
    expect(readCompactionRecord({ v: 0, at: 1, restatementSeq: 2, throughSeq: 3, eventsFloor: 0, kept: { bad: true } })).toBeUndefined();
    expect(readWritersRecord({ v: 1 })).toBeUndefined();
    const tally = new WritersTally();
    tally.writer({ writer: 4, generation: 2, fingerprint: 'a' });
    tally.writer({ writer: 2, generation: 1, fingerprint: 'b' });
    tally.restated({ v: 0, maxWriter: 7, generation: null, fingerprint: null });
    expect(tally.record()).toEqual({ v: 0, maxWriter: 7, generation: 2, fingerprint: 'a' });
  });
});

// ─── T-C4 (d) ────────────────────────────────────────────────────────────────

describe('T-C4 (d): compaction against the checkpoint store', () => {
  /** A journal compacted while the checkpoint store's latest is before the snapshot; the store kept as it was. */
  async function compactedBehind(): Promise<{ h: JournalHome; cps: ReturnType<typeof checkpointStore>; latest: Checkpoint; snapshotSeq: number }> {
    const h = await home();
    const cps = checkpointStore();
    const anchor = await readStartupAnchor({ store: cps, deployment: DEPLOYMENT, declared: true });
    const store = storeOf(h, { startupCheck: anchor });
    await store.open();
    await anchor.extend({ commit: (put) => store.commit({ put }), journalPath: join(h.dir, JOURNAL_FILE), fileOps: createFileOps(), gateNow: () => T0 });
    const latest = cps.held[cps.held.length - 1]!;
    await fill(store);
    await sinkAcked(store);
    dayLater(h);
    await dutyOf(store, h, cps).tick();
    const snapshotSeq = readCompactionRecord((await store.get(COMPACTION_KEY))!.value)!.restatementSeq;
    await store.close();
    return { h, cps, latest, snapshotSeq };
  }

  async function reopen(h: JournalHome, cps: CheckpointStore): Promise<FileStateStore> {
    const anchor = await readStartupAnchor({ store: cps, deployment: DEPLOYMENT, declared: true });
    const store = storeOf(h, { startupCheck: anchor });
    await store.open();
    await anchor.extend({ commit: (put) => store.commit({ put }), journalPath: join(h.dir, JOURNAL_FILE), fileOps: createFileOps(), gateNow: () => T0 });
    return store;
  }

  it('T-C4 (d): a crash between the rename and the restatement\'s acknowledgement: the restart verifies the kept file and re-sends', async () => {
    const { h, cps, latest, snapshotSeq } = await compactedBehind();
    expect(cps.held.at(-1)).toBe(latest);
    expect(latest.seq).toBeLessThan(snapshotSeq);
    const store = await reopen(h, cps);
    // Re-sent: the store now holds the restatement.
    expect(cps.held.at(-1)!.seq).toBe(snapshotSeq);
    await store.close();
  });

  it('T-C4 (d): the kept file deleted on schedule with an alarm_gap naming exactly the stretch: startup goes on, and the record reaches the store once it is back', async () => {
    const h = await home();
    const cps = checkpointStore();
    const anchor = await readStartupAnchor({ store: cps, deployment: DEPLOYMENT, declared: true });
    const store = storeOf(h, { startupCheck: anchor });
    await store.open();
    await anchor.extend({ commit: (put) => store.commit({ put }), journalPath: join(h.dir, JOURNAL_FILE), fileOps: createFileOps(), gateNow: () => T0 });
    await fill(store);
    await sinkAcked(store);
    dayLater(h);
    const duty = dutyOf(store, h, cps);
    await duty.tick();
    // The sink has the restatement too; only the checkpoint store is away.
    await sinkAcked(store);
    cps.down = true;
    h.clock.t += RAW_DATA_DEADLINE_MS + 1;
    await duty.tick();
    expect(existsSync(keptPath(h))).toBe(false);
    const gap = (await store.readAfter(0, { limit: 10_000 })).find((r) => r.kind === 'evidence' && r.record.phase === 'alarm_gap');
    expect(gap).toBeDefined();
    await store.close();
    // The store is back; startup accepts the alarm_gap for exactly that stretch, and its record is in the evidence chain.
    cps.down = false;
    const again = await reopen(h, cps);
    expect((await again.readAfter(0, { limit: 10_000 })).some((r) => r.kind === 'evidence' && r.record.phase === 'alarm_gap')).toBe(true);
    await again.close();
  });

  it('T-C4 (d): with the kept file deleted otherwise, altered, or an alarm_gap naming another stretch: startup is refused', async () => {
    // Deleted, no alarm_gap.
    const a = await compactedBehind();
    rmSync(keptPath(a.h));
    await expect(reopen(a.h, a.cps)).rejects.toThrow(keptFileRefusal(a.latest.seq, a.snapshotSeq, `its ${KEPT_FILE} file is missing and no alarm_gap record names seq ${a.latest.seq + 1}–${a.snapshotSeq - 1}`));
    // Altered: one byte of a record in the middle.
    const b = await compactedBehind();
    const bytes = readFileSync(keptPath(b.h));
    const at = bytes.indexOf(Buffer.from('pln_a'));
    bytes[at + 4] = 'b'.charCodeAt(0);
    writeFileSync(keptPath(b.h), bytes);
    await expect(reopen(b.h, b.cps)).rejects.toThrow(/compaction snapshot\), and its journal\.kept file doesn't verify up to the snapshot's link/);
    // An alarm_gap naming another stretch.
    const c = await compactedBehind();
    const store = storeOf(c.h);
    await store.open();
    const wrong = { v: 0, ts: T0, phase: 'alarm_gap', decisionId: 'gap_x', policyHash: POLICY, unverifiable: { fromSeq: 1, throughSeq: 2 }, seq: 0, prev: `sha384:${'0'.repeat(96)}`, evidenceSeq: 0, evidencePrev: `sha384:${'0'.repeat(96)}`, hash: `sha384:${'0'.repeat(96)}` };
    expect(await store.commit({ put: { [evidenceKey(wrong as never)]: wrong } })).toEqual({ ok: true });
    await store.close();
    rmSync(keptPath(c.h));
    await expect(reopen(c.h, c.cps)).rejects.toThrow(/alarm_gap record names another stretch/);
  });

  it('T-C4 (d): checkBeforeJournal\'s other answers: a checkpoint right before the snapshot links; a snapshot that the kept file doesn\'t reproduce is refused', async () => {
    const { h, latest, snapshotSeq } = await compactedBehind();
    const records: Parameters<typeof checkBeforeJournal>[0]['snapshot']['records'][number][] = [];
    await inspectJournal(join(h.dir, JOURNAL_FILE), createFileOps(), { onBatch: (b) => void records.push(...b.records) });
    const r = records[0]!;
    if (r.kind !== 'evidence') throw new Error('no restatement');
    const compactionRecord = records.find((x) => x.kind === 'state' && x.key === COMPACTION_KEY);
    const compaction = readCompactionRecord(compactionRecord?.kind === 'state' ? compactionRecord.value : undefined)!;
    const snapshot = { restatement: r.record as never, records: records.filter((x) => (x.kind === 'evidence' ? x.record.seq : x.seq) <= compaction.throughSeq), compaction, alarmGaps: [] };
    const args = { dir: h.dir, fileOps: createFileOps(), latest, snapshot };
    expect(await checkBeforeJournal(args)).toBe('kept_file');
    // Right before: links, or refuses.
    const right = { ...latest, seq: snapshotSeq - 1, head: r.record.prev, evidenceSeq: r.record.evidenceSeq - 1, evidenceHead: r.record.evidencePrev };
    expect(await checkBeforeJournal({ ...args, latest: right })).toBe('linked');
    await expect(checkBeforeJournal({ ...args, latest: { ...right, head: `sha384:${'9'.repeat(96)}` } })).rejects.toThrow(/doesn't link to that checkpoint/);
    await expect(checkBeforeJournal({ ...args, latest: { ...right, evidenceHead: `sha384:${'9'.repeat(96)}` } })).rejects.toThrow(/evidence chain doesn't link/);
    await expect(checkBeforeJournal({ ...args, latest: { ...right, setting: { ...SETTING, contentKeyId: 'k9' } } })).rejects.toThrow(/restates another hash setting/);
    await expect(checkBeforeJournal({ ...args, latest: { ...latest, seq: snapshotSeq + 5 } })).rejects.toThrow(/inside the snapshot/);
    // A kept file that doesn't reproduce the snapshot (one restated value edited).
    const edited = snapshot.records.map((x) => (x.kind === 'state' && x.key === 'k' ? { ...x, value: 99 } : x));
    await expect(checkBeforeJournal({ ...args, snapshot: { ...snapshot, records: edited } })).rejects.toThrow(/doesn't reproduce the snapshot's records/);
    await expect(checkBeforeJournal({ ...args, snapshot: { ...snapshot, compaction: undefined } })).rejects.toThrow(/compaction record is missing/);
    await expect(checkBeforeJournal({ ...args, latest: { ...latest, head: `sha384:${'9'.repeat(96)}` } })).rejects.toThrow(/another record at seq/);
    await expect(checkBeforeJournal({ ...args, latest: { ...latest, evidenceHead: `sha384:${'9'.repeat(96)}` } })).rejects.toThrow(/another evidence record/);
    await expect(checkBeforeJournal({ ...args, latest: { ...latest, setting: { ...SETTING, principalKeyId: 'p9' } } })).rejects.toThrow(/hash setting at seq/);
    await expect(checkBeforeJournal({ ...args, snapshot: { ...snapshot, restatement: { ...(r.record as object), evidencePrev: `sha384:${'9'.repeat(96)}` } as never } })).rejects.toThrow(/evidence chain doesn't reach/);
  });

  it('21A-02: a kept file with a batch of a newer format is refused with the newer-version text, not as a kept file that fails to verify', async () => {
    const { h, latest } = await compactedBehind();
    const records: Parameters<typeof checkBeforeJournal>[0]['snapshot']['records'][number][] = [];
    await inspectJournal(join(h.dir, JOURNAL_FILE), createFileOps(), { onBatch: (b) => void records.push(...b.records) });
    const r = records[0]!;
    if (r.kind !== 'evidence') throw new Error('no restatement');
    const compactionRecord = records.find((x) => x.kind === 'state' && x.key === COMPACTION_KEY);
    const compaction = readCompactionRecord(compactionRecord?.kind === 'state' ? compactionRecord.value : undefined)!;
    const snapshot = { restatement: r.record as never, records: records.filter((x) => (x.kind === 'evidence' ? x.record.seq : x.seq) <= compaction.throughSeq), compaction, alarmGaps: [] };
    const kept = readFileSync(keptPath(h));
    const newer = Buffer.from(kept.subarray(0, 44 + kept.readUInt32LE(24)));
    newer.writeUInt16LE(4, 4);
    newer.writeUInt32LE(batchChecksum(newer.subarray(0, 40)), 40);
    writeFileSync(keptPath(h), Buffer.concat([kept, newer]));
    await expect(checkBeforeJournal({ dir: h.dir, fileOps: createFileOps(), latest, snapshot })).rejects.toThrow(
      'MCPack: the journal was written by a newer version of MCPack (format 4); this version reads formats 1, 2 and 3. Upgrade this copy or stop it.',
    );
  });
});

// ─── A restart behind two compactions: the alarm_gap in the kept file (2026-12-10) ───

describe('a restart while the checkpoint store is behind two compactions: the alarm_gap in the kept file (§8 decision 9)', () => {
  type Stretch = { readonly fromSeq: number; readonly throughSeq: number };

  /** An `alarm_gap` record naming `stretch`, committed as the settle commits one (so it is in the chain). */
  async function commitGap(store: FileStateStore, stretch: Stretch): Promise<void> {
    const gap = buildGateEvidence({ ts: T0, phase: 'alarm_gap', decisionId: `gap_${randomBytes(16).toString('base64url')}`, policyHash: POLICY, unverifiable: stretch } as never);
    expect(await store.commit({ put: { [evidenceKey(gap)]: gap } })).toEqual({ ok: true });
  }

  /**
   * Two compactions while the checkpoint store stays at `latest`, its first checkpoint. The first compaction's kept
   * file goes either at its raw-data deadline with the store away, after the `alarm_gap` naming the stretch `missing`
   * (seq latest + 1 to its replaced head: `settle: 'deadline'`, the real sequence), or, for crafted gaps, once the
   * store acknowledged its restatement, a checkpoint the store then loses (`settle: 'anchored'`: no `alarm_gap`).
   * `inKept` gaps are committed before the second compaction, so they are in its kept file; `inJournal` gaps after
   * it. The second compaction's kept file (the first snapshot onward) waits for the store, which is away.
   */
  async function behindTwice(options: { readonly settle: 'deadline' | 'anchored'; readonly inKept?: (missing: Stretch) => Stretch[]; readonly inJournal?: (missing: Stretch) => Stretch[] }) {
    const h = await home();
    const cps = checkpointStore();
    const anchor = await readStartupAnchor({ store: cps, deployment: DEPLOYMENT, declared: true });
    const store = storeOf(h, { startupCheck: anchor });
    await store.open();
    await anchor.extend({ commit: (put) => store.commit({ put }), journalPath: join(h.dir, JOURNAL_FILE), fileOps: createFileOps(), gateNow: () => T0 });
    const latest = cps.held.at(-1)!;
    await fill(store);
    await sinkAcked(store);
    dayLater(h);
    const duty = dutyOf(store, h, cps);
    await duty.tick();
    const missing = { fromSeq: latest.seq + 1, throughSeq: readCompactionRecord((await store.get(COMPACTION_KEY))!.value)!.restatementSeq - 1 };
    await sinkAcked(store);
    if (options.settle === 'deadline') {
      cps.down = true;
      h.clock.t += RAW_DATA_DEADLINE_MS + 1;
      await duty.tick();
    } else {
      await anchorRestatement(store, cps);
      await duty.tick();
      cps.held.pop();
      cps.down = true;
    }
    expect(existsSync(keptPath(h))).toBe(false);
    for (const stretch of options.inKept?.(missing) ?? []) await commitGap(store, stretch);
    expect(await store.commit({ put: { k: 7 } })).toEqual({ ok: true });
    await sinkAcked(store);
    dayLater(h);
    await duty.tick();
    expect(store.journalMetrics().compactions).toBe(2);
    expect(existsSync(keptPath(h))).toBe(true);
    const second = readCompactionRecord((await store.get(COMPACTION_KEY))!.value)!.restatementSeq;
    for (const stretch of options.inJournal?.(missing) ?? []) await commitGap(store, stretch);
    await store.close();
    cps.down = false;
    return { h, cps, latest, missing, second };
  }

  /** A start with the startup comparison and its checkpoints, as a served copy starts. */
  async function restart(h: JournalHome, cps: CheckpointStore): Promise<FileStateStore> {
    const anchor = await readStartupAnchor({ store: cps, deployment: DEPLOYMENT, declared: true });
    const store = storeOf(h, { startupCheck: anchor });
    await store.open();
    await anchor.extend({ commit: (put) => store.commit({ put }), journalPath: join(h.dir, JOURNAL_FILE), fileOps: createFileOps(), gateNow: () => T0 });
    return store;
  }

  it('the store away past the first kept file\'s deadline, then a second compaction: a restart accepts the alarm_gap in the kept file; the store then catches up, the kept file settles, and later restarts verify as usual', async () => {
    const b = await behindTwice({ settle: 'deadline' });
    expect(b.cps.held.at(-1)).toBe(b.latest);
    const store = await restart(b.h, b.cps);
    // Its startup checkpoints reached the store, past the second snapshot.
    expect(b.cps.held.at(-1)!.seq).toBeGreaterThanOrEqual(b.second);
    await sinkAcked(store);
    await dutyOf(store, b.h, b.cps).tick();
    expect(existsSync(keptPath(b.h))).toBe(false);
    await store.close();
    const again = await restart(b.h, b.cps);
    expect((await again.get('k'))?.value).toBe(7);
    await again.close();
  });

  it('with the store caught up before the restart (the second restatement acknowledged), nothing in the kept file is needed', async () => {
    const b = await behindTwice({ settle: 'deadline' });
    const running = storeOf(b.h);
    await running.open();
    await anchorRestatement(running, b.cps);
    await running.close();
    const store = await restart(b.h, b.cps);
    expect((await store.get('k'))?.value).toBe(7);
    await store.close();
  });

  it('anything but exactly one alarm_gap in the kept file naming exactly the missing stretch is refused: none, two, wider or narrower at either end, one only in the journal, one altered; with the kept file gone, the journal\'s own alarm_gap rule is as before', async () => {
    type Behind = Awaited<ReturnType<typeof behindTwice>>;
    const refusal = (b: Behind, why: string): string =>
      keptFileRefusal(b.latest.seq, b.second, `its ${KEPT_FILE} file starts after it too (at seq ${b.missing.throughSeq + 1}, a snapshot) and ${why}`);
    const stretch = (b: Behind): string => `seq ${b.missing.fromSeq}–${b.missing.throughSeq}`;

    // The crafted gaps' control: exactly one, naming exactly the stretch, is accepted wherever it came from.
    const exact = await behindTwice({ settle: 'anchored', inKept: (m) => [m] });
    await (await restart(exact.h, exact.cps)).close();

    const none = await behindTwice({ settle: 'anchored' });
    await expect(restart(none.h, none.cps)).rejects.toThrow(refusal(none, `no alarm_gap record in it names ${stretch(none)}`));
    // The deadline's own alarm_gap and a second one, even naming the same stretch.
    const two = await behindTwice({ settle: 'deadline', inKept: (m) => [m] });
    await expect(restart(two.h, two.cps)).rejects.toThrow(refusal(two, 'it holds more than one alarm_gap record'));
    const shapes: ((m: Stretch) => Stretch)[] = [
      (m) => ({ ...m, fromSeq: m.fromSeq - 1 }),
      (m) => ({ ...m, fromSeq: m.fromSeq + 1 }),
      (m) => ({ ...m, throughSeq: m.throughSeq - 1 }),
      (m) => ({ ...m, throughSeq: m.throughSeq + 1 }),
    ];
    for (const shape of shapes) {
      const b = await behindTwice({ settle: 'anchored', inKept: (m) => [shape(m)] });
      await expect(restart(b.h, b.cps)).rejects.toThrow(refusal(b, `its alarm_gap record names another stretch than ${stretch(b)}`));
    }
    // Exactly the stretch, but in the journal after the second snapshot, not in the kept file.
    const journalOnly = await behindTwice({ settle: 'anchored', inJournal: (m) => [m] });
    await expect(restart(journalOnly.h, journalOnly.cps)).rejects.toThrow(refusal(journalOnly, `no alarm_gap record in it names ${stretch(journalOnly)}`));
    // The deadline's alarm_gap altered in the kept file: out of the chain.
    const altered = await behindTwice({ settle: 'deadline' });
    const bytes = readFileSync(keptPath(altered.h));
    const at = bytes.indexOf(Buffer.from(`"fromSeq":${altered.missing.fromSeq},"throughSeq":${altered.missing.throughSeq}`));
    expect(at).toBeGreaterThan(0);
    bytes[at + '"fromSeq":'.length] += 1;
    writeFileSync(keptPath(altered.h), bytes);
    await expect(restart(altered.h, altered.cps)).rejects.toThrow(/its journal\.kept file doesn't verify up to the snapshot's link/);
    // The kept file gone: the journal's alarm_gap must name seq latest + 1 to the second snapshot's replaced head, as before.
    const gone = await behindTwice({ settle: 'deadline' });
    rmSync(keptPath(gone.h));
    await expect(restart(gone.h, gone.cps)).rejects.toThrow(
      keptFileRefusal(gone.latest.seq, gone.second, `its ${KEPT_FILE} file is missing and no alarm_gap record names seq ${gone.latest.seq + 1}–${gone.second - 1}`),
    );
    // No bound in this test: it builds ten journals with two snapshots each (about 2.8 s alone, the same before Phase 21), so the
    // default 5 s is too tight on a loaded runner, with coverage on.
  }, 60_000);
});

// ─── 20-04: the restart residuals (carry 21; D-20-19) ────────────────────────

describe('20-04: a checkpoint at the replaced head, and the last known anchor (carry 21)', () => {
  type Stretch = { readonly fromSeq: number; readonly throughSeq: number };
  type Store = ReturnType<typeof checkpointStore>;
  /** The deployment's last known anchor: an internal state key (20-04). */
  const ANCHOR = 'mcpack/anchor';

  /** A copy started as a served copy starts: the startup comparison with the store, then its checkpoints. */
  async function restart(h: JournalHome, cps: CheckpointStore): Promise<FileStateStore> {
    const anchor = await readStartupAnchor({ store: cps, deployment: DEPLOYMENT, declared: true });
    const store = storeOf(h, { startupCheck: anchor });
    await store.open();
    await anchor.extend({ commit: (put) => store.commit({ put }), journalPath: join(h.dir, JOURNAL_FILE), fileOps: createFileOps(), gateNow: () => T0 });
    return store;
  }

  /** The journal's last evidence record. */
  async function lastEvidence(store: FileStateStore): Promise<{ readonly seq: number; readonly hash: string; readonly evidenceSeq: number }> {
    const last = (await store.readAfter(0, { limit: 1_000_000 })).filter((r) => r.kind === 'evidence').at(-1);
    if (last?.kind !== 'evidence') throw new Error('no evidence');
    return last.record;
  }

  /** The store acknowledges a checkpoint at the evidence record `record`, extending its chain (as the drain's checkpointer does). */
  function anchorAt(cps: Store, record: { readonly seq: number; readonly hash: string; readonly evidenceSeq: number }): Checkpoint {
    const top = cps.held.at(-1) ?? null;
    const cp = {
      v: 0, deployment: DEPLOYMENT, seq: record.seq, head: record.hash, evidenceSeq: record.evidenceSeq, evidenceHead: record.hash,
      policyHash: POLICY, setting: SETTING, ts: T0, prev: top === null ? null : checkpointDigest(top),
    } as unknown as Checkpoint;
    cps.held.push(cp);
    return cp;
  }

  /** Every alarm_gap record the open store reads (its kept file's too, while there is one): the stretch it names. */
  async function gapsOf(store: FileStateStore): Promise<Stretch[]> {
    const records = await store.readAfter(0, { limit: 1_000_000 });
    return records.flatMap((r) => (r.kind === 'evidence' && r.record.phase === 'alarm_gap' ? [(r.record as unknown as { unverifiable: Stretch }).unverifiable] : []));
  }

  const compactionOf = async (store: FileStateStore) => readCompactionRecord((await store.get(COMPACTION_KEY))!.value)!;

  it('settleKept (R-2): a checkpoint at exactly the replaced head anchors the kept file, which settles with no alarm_gap; one evidence record short, it waits', async () => {
    const h = await home();
    const cps = checkpointStore();
    const store = await restart(h, cps);
    await fill(store);
    await sinkAcked(store);
    // The journal's last two records before the compaction are evidence: the replaced head, and one before it.
    await unsentEvidence(store);
    const short = await lastEvidence(store);
    await unsentEvidence(store);
    const head = await lastEvidence(store);
    anchorAt(cps, short);
    dayLater(h);
    const duty = dutyOf(store, h, cps);
    await duty.tick();
    expect((await compactionOf(store)).kept).toMatchObject({ replacedHeadSeq: head.seq, anchoredSeq: short.seq, checkpoints: true });
    await sinkAcked(store);
    await duty.tick();
    expect(existsSync(keptPath(h))).toBe(true);
    // The store anchors the replaced head, long before the raw-data deadline: anchored, as startup links the snapshot to it.
    anchorAt(cps, head);
    await duty.tick();
    expect(existsSync(keptPath(h))).toBe(false);
    expect((await compactionOf(store)).kept).toBeNull();
    // What the duty learned is the deployment's last known anchor, for a compaction made while the store is away.
    expect((await store.get(ANCHOR))?.value).toEqual({ v: 0, seq: head.seq });
    expect(await gapsOf(store)).toEqual([]);
    await store.close();
  });

  /**
   * The store stops exactly at the first compaction's replaced head, then stays away or stays there past the kept
   * file's raw-data deadline; a second compaction runs, and its kept file (the first snapshot onward) waits.
   */
  async function stoppedAtHead(variant: 'away' | 'reachable') {
    const h = await home();
    const cps = checkpointStore();
    const store = await restart(h, cps);
    await fill(store);
    await sinkAcked(store);
    await unsentEvidence(store);
    const head = await lastEvidence(store);
    const latest = anchorAt(cps, head);
    dayLater(h);
    const duty = dutyOf(store, h, cps);
    await duty.tick();
    const first = await compactionOf(store);
    expect(first.kept).toMatchObject({ replacedHeadSeq: head.seq, anchoredSeq: head.seq });
    await sinkAcked(store);
    if (variant === 'away') cps.down = true;
    h.clock.t += RAW_DATA_DEADLINE_MS + 1;
    await duty.tick();
    expect(existsSync(keptPath(h))).toBe(false);
    const settleGaps = await gapsOf(store);
    expect(await store.commit({ put: { k: 7 } })).toEqual({ ok: true });
    await sinkAcked(store);
    await duty.tick();
    expect(store.journalMetrics().compactions).toBe(2);
    expect(existsSync(keptPath(h))).toBe(true);
    const second = await compactionOf(store);
    await store.close();
    cps.down = false;
    return { h, cps, latest, first, second, settleGaps };
  }

  it('a store stopped exactly at the replaced head, away or reachable: after two compactions the restart is accepted (the kept file\'s snapshot links to that checkpoint); the store then catches up, the kept file settles, and later restarts verify as usual', async () => {
    for (const variant of ['away', 'reachable'] as const) {
      const s = await stoppedAtHead(variant);
      expect(s.cps.held.at(-1)).toBe(s.latest);
      expect(s.latest.seq).toBe(s.first.restatementSeq - 1);
      const again = await restart(s.h, s.cps);
      expect((await again.get('k'))?.value).toBe(7);
      // No alarm_gap for an empty stretch: nothing between that checkpoint and the first snapshot is unverifiable.
      expect(s.settleGaps).toEqual([]);
      // The second compaction kept the anchor, whether or not the store answered then.
      expect(s.second.kept).toMatchObject({ anchoredSeq: s.latest.seq });
      // Startup's checkpoints reached the store, through the second snapshot; the kept file then settles.
      expect(s.cps.held.at(-1)!.seq).toBe(s.second.restatementSeq);
      await sinkAcked(again);
      await dutyOf(again, s.h, s.cps).tick();
      expect(existsSync(keptPath(s.h))).toBe(false);
      await again.close();
      const later = await restart(s.h, s.cps);
      expect((await later.get('k'))?.value).toBe(7);
      await later.close();
    }
  });

  it('checkBeforeJournal at that boundary: the kept file\'s snapshot must link to the checkpoint in both chains and restate its setting; a seq before it still needs the alarm_gap, a seq after it the same record, and an altered kept file is refused', async () => {
    const s = await stoppedAtHead('away');
    const records: JournalRecord[] = [];
    await inspectJournal(join(s.h.dir, JOURNAL_FILE), createFileOps(), { onBatch: (b) => void records.push(...b.records) });
    const r = records[0]!;
    if (r.kind !== 'evidence') throw new Error('no restatement');
    const compactionRecord = records.find((x) => x.kind === 'state' && x.key === COMPACTION_KEY);
    const compaction = readCompactionRecord(compactionRecord?.kind === 'state' ? compactionRecord.value : undefined)!;
    const snapshot = { restatement: r.record as never, records: records.filter((x) => (x.kind === 'evidence' ? x.record.seq : x.seq) <= compaction.throughSeq), compaction, alarmGaps: [] };
    const args = { dir: s.h.dir, fileOps: createFileOps(), latest: s.latest, snapshot };
    const keptFrom = s.first.restatementSeq;
    const refusal = (why: string) => keptFileRefusal(s.latest.seq, r.record.seq, `its ${KEPT_FILE} file starts right after it (at seq ${keptFrom}, a snapshot) and ${why}`);
    expect(await checkBeforeJournal(args)).toBe('kept_file_linked');
    const other = `sha384:${'9'.repeat(96)}`;
    await expect(checkBeforeJournal({ ...args, latest: { ...s.latest, head: other } as Checkpoint })).rejects.toThrow(refusal("that snapshot doesn't link to it"));
    await expect(checkBeforeJournal({ ...args, latest: { ...s.latest, evidenceHead: other } as Checkpoint })).rejects.toThrow(refusal("that snapshot's evidence chain doesn't link to it"));
    await expect(checkBeforeJournal({ ...args, latest: { ...s.latest, setting: { ...SETTING, contentKeyId: 'k9' } } })).rejects.toThrow(refusal('that snapshot restates another hash setting'));
    // One before: the stretch to the snapshot isn't empty, and no alarm_gap names it.
    await expect(checkBeforeJournal({ ...args, latest: { ...s.latest, seq: s.latest.seq - 1 } })).rejects.toThrow(
      keptFileRefusal(s.latest.seq - 1, r.record.seq, `its ${KEPT_FILE} file starts after it too (at seq ${keptFrom}, a snapshot) and no alarm_gap record in it names seq ${s.latest.seq}–${s.latest.seq}`),
    );
    // One after: inside the kept file, whose record there has another hash.
    await expect(checkBeforeJournal({ ...args, latest: { ...s.latest, seq: keptFrom } })).rejects.toThrow(`its ${KEPT_FILE} file has another record at seq ${keptFrom}`);
    // A kept file that doesn't reproduce the snapshot.
    const edited = snapshot.records.map((x) => (x.kind === 'state' && x.key === 'k' ? { ...x, value: 99 } : x));
    await expect(checkBeforeJournal({ ...args, snapshot: { ...snapshot, records: edited } })).rejects.toThrow(/doesn't reproduce the snapshot's records/);
    // A kept file altered after its first record.
    const bytes = readFileSync(keptPath(s.h));
    const at = bytes.indexOf(Buffer.from('pln_a'));
    expect(at).toBeGreaterThan(0);
    bytes[at + 4] = 'b'.charCodeAt(0);
    writeFileSync(keptPath(s.h), bytes);
    await expect(checkBeforeJournal(args)).rejects.toThrow(/its journal\.kept file doesn't verify up to the snapshot's link/);
  });

  /**
   * The store anchors a record after `fill`, then is away from right after the first compaction, across two raw-data
   * deadlines: each kept file goes with an alarm_gap, and the second compaction is made while the store is away. With
   * `third`, a third compaction runs too (still away), so the second alarm_gap is in the kept file.
   */
  async function awayAcrossTwoDeadlines(third: boolean) {
    const h = await home();
    const cps = checkpointStore();
    const store = await restart(h, cps);
    await fill(store);
    await sinkAcked(store);
    const latest = anchorAt(cps, await lastEvidence(store));
    expect(await store.commit({ put: { k: 3 } })).toEqual({ ok: true });
    dayLater(h);
    const duty = dutyOf(store, h, cps);
    await duty.tick();
    await sinkAcked(store);
    cps.down = true;
    h.clock.t += RAW_DATA_DEADLINE_MS + 1;
    await duty.tick();
    expect(existsSync(keptPath(h))).toBe(false);
    expect(await store.commit({ put: { k: 7 } })).toEqual({ ok: true });
    await sinkAcked(store);
    await duty.tick();
    expect(store.journalMetrics().compactions).toBe(2);
    const second = await compactionOf(store);
    await sinkAcked(store);
    h.clock.t += RAW_DATA_DEADLINE_MS + 1;
    await duty.tick();
    expect(existsSync(keptPath(h))).toBe(false);
    if (third) {
      expect(await store.commit({ put: { k: 8 } })).toEqual({ ok: true });
      await sinkAcked(store);
      await duty.tick();
      expect(store.journalMetrics().compactions).toBe(3);
      expect(existsSync(keptPath(h))).toBe(true);
    }
    const gaps = await gapsOf(store);
    await store.close();
    cps.down = false;
    return { h, cps, latest, second, gaps };
  }

  it('the store away across two raw-data deadlines, the second compaction made while it is away: the alarm_gap names exactly the unverifiable stretch, and the restart is accepted, the second kept file gone or a third compaction\'s kept file holding that alarm_gap', async () => {
    for (const third of [false, true]) {
      const s = await awayAcrossTwoDeadlines(third);
      const again = await restart(s.h, s.cps);
      expect((await again.get('k'))?.value).toBe(third ? 8 : 7);
      // The compaction made while the store was away carried the last known anchor.
      expect(s.second.kept).toMatchObject({ anchoredSeq: s.latest.seq });
      // The second alarm_gap names the store's latest + 1 through the second snapshot's replaced head.
      expect(s.gaps.at(-1)).toEqual({ fromSeq: s.latest.seq + 1, throughSeq: s.second.restatementSeq - 1 });
      if (third) {
        // Startup's checkpoints reached the store; the third kept file then settles.
        await sinkAcked(again);
        await dutyOf(again, s.h, s.cps).tick();
        expect(existsSync(keptPath(s.h))).toBe(false);
      }
      await again.close();
      await (await restart(s.h, s.cps)).close();
    }
  });

  it('a first compaction made while the store is away carries the anchor the journal records (the drain\'s checkpointer records each append): the alarm_gap at its deadline names exactly the stretch after it, and the restart is accepted', async () => {
    const h = await home();
    const cps = checkpointStore();
    const store = await restart(h, cps);
    await fill(store);
    await sinkAcked(store);
    // The drain's checkpointer anchors the acknowledged evidence and records it; then the store goes away.
    const known = anchorAt(cps, await lastEvidence(store)).seq;
    const current = await store.get(ANCHOR);
    expect(await store.commit({ expect: { [ANCHOR]: current?.version ?? 0 }, put: { [ANCHOR]: { v: 0, seq: known } } })).toEqual({ ok: true });
    cps.down = true;
    dayLater(h);
    const duty = dutyOf(store, h, cps);
    await duty.tick();
    const compaction = await compactionOf(store);
    await sinkAcked(store);
    h.clock.t += RAW_DATA_DEADLINE_MS + 1;
    await duty.tick();
    expect(existsSync(keptPath(h))).toBe(false);
    const gaps = await gapsOf(store);
    await store.close();
    cps.down = false;
    const again = await restart(h, cps);
    expect((await again.get('k'))?.value).toBe(2);
    await again.close();
    expect(compaction.kept).toMatchObject({ anchoredSeq: known });
    expect(gaps).toEqual([{ fromSeq: known + 1, throughSeq: compaction.restatementSeq - 1 }]);
  });

  it('the last known anchor while the store is away: none recorded, none carried (the alarm_gap starts at seq 1, as before); a record is carried', async () => {
    const h = await home();
    const cps = checkpointStore();
    const store = storeOf(h);
    await store.open();
    await fill(store);
    await sinkAcked(store);
    cps.down = true;
    dayLater(h);
    const duty = dutyOf(store, h, cps);
    await duty.tick();
    expect((await compactionOf(store)).kept).toMatchObject({ anchoredSeq: null });
    await sinkAcked(store);
    h.clock.t += RAW_DATA_DEADLINE_MS + 1;
    await duty.tick();
    const first = await compactionOf(store);
    expect(await gapsOf(store)).toEqual([{ fromSeq: 1, throughSeq: first.restatementSeq - 1 }]);
    expect(await store.get(ANCHOR)).toBeUndefined();
    // A recorded anchor (the store held seq 3 before it went away) is carried into the next compaction.
    expect(await store.commit({ put: { [ANCHOR]: { v: 0, seq: 3 }, k: 9 } })).toEqual({ ok: true });
    await sinkAcked(store);
    await duty.tick();
    expect(store.journalMetrics().compactions).toBe(2);
    expect((await compactionOf(store)).kept).toMatchObject({ anchoredSeq: 3 });
    await store.close();
  });
});

// ─── FL-2, RA-13 ─────────────────────────────────────────────────────────────

describe('bounded state', () => {
  it('FL-2: 1,000 users at their limits keep the snapshot under the stated bound (8 MiB), and expired plans leave it', async () => {
    const h = await home();
    const store = storeOf(h);
    await store.open();
    // Each user: an approved plan, a closed (expired) plan, an admission record, a rolling cap at its limit.
    for (let u = 0; u < 1_000; u += 1) {
      const id = String(u).padStart(4, '0');
      expect(
        await store.commit({
          put: {
            [`plan/${tag('k1', 'a' + id.slice(1))}-${id}`]: { v: 1, id: `pln_${id}`, status: 'approved', goal: 'g'.repeat(200) },
            [`plan/${tag('k1', 'b' + id.slice(1))}-${id}`]: { v: 1, id: `pln_x${id}`, status: 'closed', goal: 'g'.repeat(200) },
            [`admission/${tag('k1', 'c' + id.slice(1))}-${id}`]: { open: [{ until: T0 + 3_600_000 }], holds: [T0], rate: { tokens: 0, at: T0 }, aboveCap: [], unused: [] },
            [`rolling/${tag('k1', 'd' + id.slice(1))}-${id}`]: { v: 1, buckets: [[T0, 5, 0]], windowSeconds: 86_400 },
          },
        }),
      ).toEqual({ ok: true });
    }
    await sinkAcked(store);
    dayLater(h);
    await dutyOf(store, h).tick();
    const bytes = statSync(join(h.dir, JOURNAL_FILE)).size;
    expect(bytes).toBeLessThan(8 * 1024 * 1024);
    let closed = 0;
    for await (const [, v] of store.scan('plan/')) if ((v.value as { status: string }).status === 'closed') closed += 1;
    expect(closed).toBe(0);
    await store.close();
  }, 60_000);

  it('RA-13 (full): with 64 seals per key and two copies, seals are reserved before sealing; 100 restarts plus compaction add only the one counter per key, which never goes down', async () => {
    const h = await home();
    const locks = memoryLocks();
    const a = storeOf(h, { locks });
    await a.open();
    const b = storeOf(h, { locks });
    await b.open();
    const request = key('r1');
    const perHold = 8;
    const counterA = new SealCounter(stateSealCounterStore(a), { limit: 64 });
    const counterB = new SealCounter(stateSealCounterStore(b), { limit: 64 });
    let reserved = 0;
    for (let i = 0; ; i += 1) {
      try {
        await (i % 2 === 0 ? counterA : counterB).reserve(request, perHold);
        reserved += perHold;
      } catch (error) {
        expect(error).toBeInstanceOf(SealLimitError);
        break;
      }
    }
    expect(reserved).toBe(Math.floor(64 / perHold) * perHold);
    const counter = sealCounterKey(request);
    await a.catchUp();
    expect((await a.get<number>(counter))!.value).toBe(reserved);
    await b.close();
    // 100 restarts of the second copy, each trying to reserve once more: refused, nothing added.
    for (let i = 0; i < 100; i += 1) {
      const c = storeOf(h, { locks });
      await c.open();
      await expect(new SealCounter(stateSealCounterStore(c), { limit: 64 }).reserve(request, 1)).rejects.toBeInstanceOf(SealLimitError);
      await c.close();
    }
    await a.catchUp();
    await sinkAcked(a);
    dayLater(h);
    await dutyOf(a, h).tick();
    expect(a.journalMetrics().compactions).toBe(1);
    const counters: string[] = [];
    for await (const [k, v] of a.scan('seal-counter:')) {
      counters.push(k);
      expect(v.value).toBe(reserved);
    }
    expect(counters).toEqual([counter]);
    await a.close();
  }, 120_000);
});

// ─── RA-9, RD-9: deleted data leaves the disk ────────────────────────────────

/** The gate's keys for one deployment. */
function keys(): GateKeys {
  return { content: ring(key('c1')), principal: ring(key('p1')), request: ring(key('r1')) };
}

/** Mark the sink caught up and compact now; the kept file goes at once (no checkpoint store). */
async function compactNow(store: FileStateStore, h: JournalHome): Promise<void> {
  await sinkAcked(store);
  // A day later only when no trigger is due yet (deleted sealed data makes one due an hour after the file started).
  if (compactionDue(store.compactionStatus(), store.clock.now()) === null) dayLater(h);
  await dutyOf(store, h).tick();
  expect(existsSync(keptPath(h))).toBe(false);
}

describe('RA-9 and RD-9: what compaction removes from the disk', () => {
  it('RA-9 (full): after held calls with low-entropy arguments are approved, denied and expired, and compaction with the kept file deleted, the journal directory and the sink hold nothing unkeyed beyond the profile; a brute force reproduces no statementDigest', async () => {
    const h = await home();
    const g = await startGate(h, { keys: keys() });
    const handle = await g.planHandle();
    const cases = [
      { invoice_id: 'inv-7', amount: 12_345 },
      { invoice_id: 'inv-8', amount: 15_000 },
      { invoice_id: 'inv-9', amount: 18_200 },
    ];
    const ids: string[] = [];
    const salts: string[] = [];
    for (const args of cases) {
      const id = await g.held('issue_refund', { ...args, plan_handle: handle });
      ids.push(id);
      const sealed = (await g.store.get<{ ct: string }>(requestKeyOf(holdKeyOf(g.keys.content, id))))!.value;
      salts.push(JSON.stringify(sealed));
    }
    expect(await g.decide(BOB, ids[0]!)).toEqual({ ok: true, status: 'executing' });
    await g.settled();
    expect(await g.decide(BOB, ids[1]!, 'deny')).toEqual({ ok: true, status: 'denied' });
    g.advance(3_600_000);
    expect(await g.decide(BOB, ids[2]!)).toEqual({ ok: false, reason: 'expired' });
    const statement = (await g.record(ids[0]!))!;
    // The sink: every evidence record, as the drain would hand them over.
    const sink = (await g.store.readAfter(0, { limit: 100_000 })).flatMap((r) => (r.kind === 'evidence' ? [JSON.stringify(r.record)] : [])).join('\n');
    await compactNow(g.store, h);
    await g.close();

    const disk = journalBytes(h.dir);
    for (const text of [disk, sink]) {
      // No sealed request left once its hold was decided and compaction ran (the salts are inside it).
      for (const s of salts) expect(text).not.toContain(s.slice(10, 80));
      // A raw target only inside facts: the profile is `facts`.
      const outside = text.replace(/"facts":\{[^}]*\}/g, '').match(/inv-[0-9]+/g) ?? [];
      expect(outside).toEqual([]);
      // No unkeyed digest of the arguments, the request or the requester, for any candidate.
      const digests = new Set(text.match(/\b(?:sha256|sha384|sha512):[0-9a-f]+/g) ?? []);
      for (let amount = 0; amount <= 20_000; amount += 1) {
        for (const invoice_id of ['inv-7', 'inv-8', 'inv-9', 'inv-1']) {
          const args = canonicalise({ amount, invoice_id });
          for (const input of [args, canonicalise({ tool: 'issue_refund', args: { amount, invoice_id } })]) {
            expect(digests.has(`sha384:${createHash('sha384').update(input).digest('hex')}`)).toBe(false);
          }
        }
      }
      for (const alg of ['sha256', 'sha384', 'sha512'] as const) {
        expect(digests.has(`${alg}:${createHash(alg).update(canonicalise(requesterOf(ALICE))).digest('hex')}`)).toBe(false);
      }
    }
    // A statement rebuilt from a guess, without the salts, reproduces no persisted statement digest.
    for (let amount = 12_000; amount <= 13_000; amount += 1) {
      const guess = holdStatement({
        resource: 'urn:mcpack:approver',
        holdId: ids[0]!,
        hold: statement,
        requestDigest: jsonDigest({ request: { tool: 'issue_refund', args: { amount, invoice_id: 'inv-7' } } }),
        requesterDigest: jsonDigest({ requester: requesterOf(ALICE) }),
        planScope: null,
      });
      expect(disk.includes(statementDigestOf(guess))).toBe(false);
    }
  }, 120_000);

  it('RD-9: after the dead-letter retention, the sealed request and salts are gone from the journal bytes and the sink; the tombstone stays settleable', async () => {
    const h = await home();
    const g = await startGate(h, { keys: keys() });
    const holdId = await g.deadLetter();
    const sealed = JSON.stringify((await g.store.get(requestKeyOf(holdKeyOf(g.keys.content, holdId))))!.value);
    expect(journalBytes(h.dir)).toContain(sealed.slice(10, 80));
    // Past the 7-day retention, inside the tombstone's next 24 hours.
    g.advance(7 * 24 * 3_600_000 + 3_600_000);
    await g.sweep();
    expect(await g.store.get(requestKeyOf(holdKeyOf(g.keys.content, holdId)))).toBeUndefined();
    expect((await g.record(holdId))!.status).toBe('uncertain');
    const sink = (await g.store.readAfter(0, { limit: 100_000 })).flatMap((r) => (r.kind === 'evidence' ? [JSON.stringify(r.record)] : [])).join('\n');
    expect(sink).not.toContain(sealed.slice(10, 80));
    await compactNow(g.store, h);
    expect(journalBytes(h.dir)).not.toContain(sealed.slice(10, 80));
    // Settling still works from the tombstone.
    expect(await g.act(OPS, holdId, { action: 'settle_done', resultRef: 'ref-1' } as never)).toMatchObject({ ok: true });
    await g.close();
  }, 60_000);
});

// ─── Edges ───────────────────────────────────────────────────────────────────

describe('compaction: edges', () => {
  it('the snapshot drops old-setting final holds with their request, result, action, grants and dedupe entry, and spent old-key windows; keeps what it can\'t read; remaps positions past acknowledged events', () => {
    const old = tag('k0');
    const state = new Map<string, unknown>([
      ['hold/x', { status: 'closed', contentHash: old, dedupeKey: 'hold-dedupe/k' }],
      ['hold-request/x', 'r'],
      ['hold-result/x', 'r'],
      ['hold-action/x', 'a'],
      ['hold-grant/x/0', 'g'],
      ['hold-grant/z/0', 'g'],
      ['hold-dedupe/k', { holdKey: 'hold/x' }],
      ['hold/y', 'not a hold'],
      ['hold/z', { status: 'completed', contentHash: tag('k1') }],
      [`rolling/${old}`, { v: 1, buckets: [[T0 - 10 * 86_400_000, 1, 0]], windowSeconds: 60 }],
      [`usage/${old}`, { v: 1, buckets: [], windowSeconds: 0 }],
      [`admission/${old}`, { open: [] }],
      ['outbox-cursor/w', { v: 1, seq: 12 }],
      ['outbox-cursor/v', { v: 1, seq: 5 }],
    ]);
    const events = [11, 12, 13].map((seq) => ({ seq, event: { v: 0, eventId: `e${seq}` } }));
    const head = { seq: 20, hash: `sha384:${'a'.repeat(96)}` as const, evidenceSeq: 3, evidenceHash: `sha384:${'c'.repeat(96)}` as const };
    const snap = buildSnapshot(
      { state, events, writers: { v: 0, maxWriter: 1, generation: null, fingerprint: null } },
      { head, setting: { ...SETTING, contentKeyId: 'k1' }, at: T0, policyHash: POLICY, decisionId: 'cp_e', eventsFloor: 10, kept: null },
    );
    const keys = snap.records.flatMap((r) => (r.kind === 'state' ? [r.key] : []));
    for (const gone of ['hold/x', 'hold-request/x', 'hold-result/x', 'hold-action/x', 'hold-grant/x/0', 'hold-dedupe/k', `rolling/${old}`]) expect(keys).not.toContain(gone);
    // 21A-18: an old-key admission record the carried list doesn't name goes too, nothing reads it.
    expect(keys).not.toContain(`admission/${old}`);
    for (const kept of ['hold/y', 'hold/z', 'hold-grant/z/0', `usage/${old}`]) expect(keys).toContain(kept);
    const firstEvent = head.seq + 1 + keys.length + 1;
    const cursor = (name: string) => (snap.records.find((r) => r.kind === 'state' && r.key === `outbox-cursor/${name}`) as { value: { seq: number } }).value.seq;
    expect(cursor('w')).toBe(firstEvent + 1);
    expect(cursor('v')).toBe(head.seq + 1);
    expect(snap.dropped).toEqual({ keys: 8, events: 0 });
    expect(sealSnapshot([], head, SETTING, T0, 1).batches).toEqual([]);
    expect(readCompactionRecord({ v: 0, at: 1, restatementSeq: 2, throughSeq: 'x', eventsFloor: 0, kept: null })).toBeUndefined();
    expect(carriedIds(undefined)).toEqual(new Set());
  });

  it('the duty: a tick that throws is swallowed; its timer ticks; the default log; a newer anchor is remembered while the kept file waits', async () => {
    let throws = 0;
    const failing = { catchUp: async () => { throws += 1; throw new Error('no'); } } as unknown as CompactingStore;
    const d1 = createCompactionDuty({ store: failing, deployment: DEPLOYMENT, subscribers: () => [], gateNow: () => T0, policyHash: POLICY, tickMs: 1_000 });
    vi.useFakeTimers();
    try {
      d1.start(handle());
      await vi.advanceTimersByTimeAsync(2_500);
      await d1.stop('stopped');
    } finally {
      vi.useRealTimers();
    }
    expect(throws).toBe(2);

    // The default log is console.error.
    const h = await home();
    const store = storeOf(h);
    await store.open();
    await fill(store);
    const cps = checkpointStore();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const d2 = createCompactionDuty({ store, checkpoints: cps, deployment: DEPLOYMENT, subscribers: () => ['w'], gateNow: () => store.clock.now(), policyHash: POLICY, timers: false });
    d2.start(handle());
    await d2.tick();
    expect(store.journalMetrics().compactions).toBe(0);
    dayLater(h);
    await d2.tick();
    const restatement = readCompactionRecord((await store.get(COMPACTION_KEY))!.value)!.kept!.restatementSeq;
    // A checkpoint the store acknowledged meanwhile, still before the restatement: remembered for an alarm_gap.
    cps.held.push({ v: 0, deployment: DEPLOYMENT, seq: 1, head: `sha384:${'1'.repeat(96)}`, evidenceSeq: 1, evidenceHead: `sha384:${'1'.repeat(96)}`, policyHash: POLICY, setting: SETTING, ts: T0, prev: null } as unknown as Checkpoint);
    await d2.tick();
    expect(readCompactionRecord((await store.get(COMPACTION_KEY))!.value)!.kept).toMatchObject({ anchoredSeq: 1, restatementSeq: restatement });
    h.clock.t += RAW_DATA_DEADLINE_MS + 1;
    await d2.tick();
    expect(quiet).toHaveBeenCalledWith(expect.stringContaining("compaction's kept file"));
    quiet.mockRestore();
    await store.close();
  });

  it("the store: compaction's hold of the write lock is stamped and counted as an exclusive section, apart from flushes (MC-5's diagnosis)", async () => {
    const h = await home();
    // A timer that counts its readings: the stamps and the metrics then match exactly.
    let t = 0;
    const stamps: [number, number, number, 'flush' | 'exclusive'][] = [];
    const store = storeOf(h, { timer: () => (t += 1), flushStamps: (w, a, r, kind) => void stamps.push([w, a, r, kind]) });
    await store.open();
    await fill(store);
    await sinkAcked(store);
    expect(store.journalMetrics().exclusive).toEqual({ holds: 0, maxHoldMs: 0, maxLockWaitMs: 0 });
    expect(await store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true });
    const exclusive = stamps.filter(([, , , kind]) => kind === 'exclusive');
    expect(exclusive).toHaveLength(1);
    const [waitStart, acquired, released] = exclusive[0]!;
    expect(waitStart).toBeLessThan(acquired);
    expect(acquired).toBeLessThan(released);
    const m = store.journalMetrics();
    expect(m.exclusive).toEqual({ holds: 1, maxHoldMs: released - acquired, maxLockWaitMs: acquired - waitStart });
    // No flush: every other stamp is one, and there are as many as the flushes counted.
    expect(stamps.filter(([, , , kind]) => kind === 'flush')).toHaveLength(m.flushes);
    await store.close();
  });

  it('the store: a lost duty or nothing new compacts nothing; a failed snapshot write leaves the journal as it was; the switch API refuses misuse', async () => {
    const h = await home();
    const fault = faultFs();
    const store = storeOf(h, { fileOps: createFileOps(fault.raw) });
    await store.open();
    await fill(store);
    expect(await store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: { 'k': 999 } })).toEqual({ done: false, reason: 'lost_duty' });
    expect(await store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: { 'nope': 1 } })).toEqual({ done: false, reason: 'lost_duty' });
    await sinkAcked(store);
    expect(await store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true });
    expect(await store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).toEqual({ done: false, reason: 'nothing' });
    await expect(store.announceSwitch({ carried: null })).rejects.toThrow('no startup switch is pending');
    await store.writeWriterRecord();
    expect(store.retiredKeys()).toEqual({ content: new Set(), principal: new Set() });
    // This compaction's file is gone already (nothing waited for it).
    expect(await store.deleteKeptFile(readCompactionRecord((await store.get(COMPACTION_KEY))!.value)!.restatementSeq)).toBe(false);
    expect(await store.freeBytes()).toBeGreaterThan(0);
    expect(await store.commit({ put: { k: 3 } })).toEqual({ ok: true });
    fault.fail('write', 'ENOSPC');
    await expect(store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).rejects.toThrow();
    await store.close();
  });

  it('readAfter below the current file: a kept file that isn\'t the one it continues is skipped, one that can\'t be read is an error; a limit stops inside the kept file', async () => {
    const h = await home();
    const store = storeOf(h);
    await store.open();
    await fill(store);
    dayLater(h);
    await dutyOf(store, h).tick();
    expect(existsSync(keptPath(h))).toBe(true);
    expect(await store.readAfter(0, { limit: 1 })).toHaveLength(1);
    expect((await store.readAfter(0, { limit: 1 }))[0]).toMatchObject({ kind: 'evidence', record: { seq: 1 } });
    // An I/O error (root reads any file): never taken for a file that isn't there.
    if (process.getuid?.() !== 0) {
      chmodSync(keptPath(h), 0o000);
      await expect(store.readAfter(0, { limit: 1 })).rejects.toThrow(keptFileUnreadableMessage('EACCES'));
      chmodSync(keptPath(h), 0o600);
    }
    // Not the journal the snapshot continues: skipped.
    writeFileSync(keptPath(h), 'not a journal');
    expect((await store.readAfter(0, { limit: 1 }))[0]).toMatchObject({ kind: 'evidence', record: { reason: 'restatement' } });
    await store.close();
  });

  it('a copy refuses a replacement that doesn\'t continue what it read (a rolled-back snapshot): the failed state', async () => {
    const h = await home();
    const a = storeOf(h);
    await a.open();
    await fill(a);
    await sinkAcked(a);
    dayLater(h);
    await dutyOf(a, h).tick();
    const snapshot = readFileSync(join(h.dir, JOURNAL_FILE));
    const b = storeOf(h);
    await b.open();
    for (let i = 0; i < 3; i += 1) expect(await b.commit({ put: { [`x${i}`]: i } })).toEqual({ ok: true });
    // The snapshot alone, as a new file over the journal: it starts before what b read.
    writeFileSync(join(h.root, 'rolled'), snapshot);
    renameSync(join(h.root, 'rolled'), join(h.dir, JOURNAL_FILE));
    await b.catchUp();
    expect(b.journalMetrics().state).toBe('failed');
    expect(h.logs.some((l) => l.includes("doesn't continue the seq"))).toBe(true);
    await a.close();
    await b.close();
  });

  it('T-C4 (d): a kept file that is itself a snapshot verifies at startup (the second compaction\'s)', async () => {
    const h = await home();
    const cps = checkpointStore();
    const anchor = await readStartupAnchor({ store: cps, deployment: DEPLOYMENT, declared: true });
    const store = storeOf(h, { startupCheck: anchor });
    await store.open();
    await anchor.extend({ commit: (put) => store.commit({ put }), journalPath: join(h.dir, JOURNAL_FILE), fileOps: createFileOps(), gateNow: () => T0 });
    await fill(store);
    expect(await store.commit({ put: { gone: 1 } })).toEqual({ ok: true });
    expect(await store.commit({ put: { gone: null } })).toEqual({ ok: true });
    await sinkAcked(store);
    dayLater(h);
    const duty = dutyOf(store, h, cps);
    await duty.tick();
    // The store acknowledges the first restatement; the kept file goes; then a second compaction.
    await sinkAcked(store);
    const first = readCompactionRecord((await store.get(COMPACTION_KEY))!.value)!.restatementSeq;
    const r = (await store.readAfter(first - 1, { limit: 1 }))[0]!;
    if (r.kind !== 'evidence') throw new Error('no restatement');
    cps.held.push({ v: 0, deployment: DEPLOYMENT, seq: r.record.seq, head: r.record.hash, evidenceSeq: r.record.evidenceSeq, evidenceHead: r.record.hash, policyHash: POLICY, setting: SETTING, ts: T0, prev: null } as unknown as Checkpoint);
    await duty.tick();
    expect(existsSync(keptPath(h))).toBe(false);
    expect(await store.commit({ put: { k: 5 } })).toEqual({ ok: true });
    await sinkAcked(store);
    dayLater(h);
    await duty.tick();
    expect(store.journalMetrics().compactions).toBe(2);
    await store.close();
    const again = storeOf(h, { startupCheck: await readStartupAnchor({ store: cps, deployment: DEPLOYMENT, declared: true }) });
    await again.open();
    expect((await again.get('k'))?.value).toBe(5);
    await again.close();
  });

  it('the writer\'s exclusive section: waits for a flush in flight; a lock that breaks, isn\'t had, or a catch-up that fails ends it; a repaired tail\'s gap is written first', async () => {
    const h = await home();
    const fileOps = createFileOps();
    const path = join(h.dir, 'w-journal');
    const fd = await createFileDurably(fileOps, path);
    const clock = createGateClock({ wall: () => T0 });
    const lock = (acquire: () => Promise<boolean>) => ({ acquire, release: () => undefined, contended: false, handoffWindowMs: 0 }) as unknown as WriteLock;
    const broken = new JournalWriter({ fileOps, fd, offset: 0, chain: JournalChain.empty(), lock: lock(async () => { throw new Error('lock broke'); }), writer: 1, clock });
    expect(await broken.exclusive(async () => 1)).toBeUndefined();
    expect(broken.failure).not.toBeNull();
    expect(await broken.exclusive(async () => 2)).toBeUndefined();
    const notHad = new JournalWriter({ fileOps, fd, offset: 0, chain: JournalChain.empty(), lock: lock(async () => false), writer: 1, clock });
    expect(await notHad.exclusive(async () => 1)).toBeUndefined();
    const failing = new JournalWriter({ fileOps, fd, offset: 0, chain: JournalChain.empty(), lock: lock(async () => true), writer: 1, clock, beforeWrite: async () => { throw new Error('damaged'); } });
    expect(await failing.exclusive(async () => 1)).toBeUndefined();
    expect(failing.failure).not.toBeNull();
    // A gap first (here: the deployment's first record), then the body; a queued batch waits and is flushed after.
    let prepended = 0;
    const ok = new JournalWriter({
      fileOps, fd, offset: 0, chain: JournalChain.empty(), lock: lock(async () => true), writer: 1, clock, idleFlushMs: 1,
      beforeWrite: async () => (prepended++ === 0 ? [prepareRecord(firstCheckpoint(SETTING, T0), 'sha384')] : []),
      onPrepended: () => undefined,
    });
    const order: string[] = [];
    ok.enqueue({ records: [prepareRecord(stateRecord('a', 1), 'sha384')], keys: new Set(['a']), durable: true, decides: false, notAfter: undefined, bytes: 600, done: () => order.push('queued'), fail: () => order.push('failed') });
    expect(await ok.exclusive(async () => { order.push('body'); return 7; })).toBe(7);
    await ok.drain({ timeoutMs: 1_000 });
    expect(order).toEqual(['queued', 'body']);
    await fileOps.close(fd);
  });
});

// ─── Option B: the snapshot drafted before the write lock ────────────────────

describe('compaction, option B: drafted before the write lock', () => {
  const S384: HashSetting = { alg: 'sha384', contentKeyId: 'k1', principalKeyId: 'p1' };
  const head = { seq: 40, hash: `sha384:${'a'.repeat(96)}` as const, evidenceSeq: 7, evidenceHash: `sha384:${'c'.repeat(96)}` as const };
  const params = { head, setting: S384, at: T0, policyHash: POLICY, decisionId: 'cp_b', eventsFloor: 0, kept: null };
  const writers = { v: 0 as const, maxWriter: 2, generation: 1, fingerprint: 'f' };
  const bytesOf = (sealed: ReturnType<typeof sealSnapshot>) => Buffer.concat(sealed.batches.map((b) => Buffer.from(b.bytes)));

  it('the snapshot sealed with a draft taken before a delta (changed, removed and added keys) is byte for byte the one sealed with none, and so is its chain', async () => {
    const before = new Map<string, unknown>();
    for (let i = 0; i < 3_000; i += 1) before.set(`op/${String(i).padStart(5, '0')}`, { v: 1, status: 'completed', n: i, pad: 'p'.repeat(1_000), unicode: 'ä€😀' });
    before.set(`rolling/${tag('k1')}`, { v: 1, buckets: [[T0, 1, 0]], windowSeconds: 60 });
    before.set('outbox-cursor/w', { v: 1, seq: 3 });
    const draft = await draftSnapshot([...before], 'sha384', { sliceMs: 0.5 });
    // The delta: a value changed (a new object), one removed, one added, one rewritten with equal content (a new object).
    const after = new Map(before);
    after.set('op/00007', { v: 1, status: 'failed', n: 7 });
    after.delete('op/00008');
    after.set('op/99999', { v: 1, status: 'completed', n: 99_999 });
    after.set('op/00009', { ...(before.get('op/00009') as object) });
    const events = [{ seq: 5, event: { v: 0, eventId: 'e5' } }];
    const records = buildSnapshot({ state: after, events, writers }, params).records;
    const reference = sealSnapshot(records, head, S384, T0, 3);
    const drafted = sealSnapshot(records, head, S384, T0, 3, draft);
    expect(drafted.batches.length).toBeGreaterThan(0);
    expect(bytesOf(drafted).equals(bytesOf(reference))).toBe(true);
    expect([drafted.chain.headSeq, drafted.chain.head, drafted.chain.evidenceSeq, drafted.bytes]).toEqual([reference.chain.headSeq, reference.chain.head, reference.chain.evidenceSeq, reference.bytes]);
    // Split across several batches the same way.
    expect(drafted.batches.map((b) => b.records.length)).toEqual(reference.batches.map((b) => b.records.length));
    // A draft under another method is never reused, and the result is the same.
    const other = await draftSnapshot([...before], 'sha512');
    expect(bytesOf(sealSnapshot(records, head, S384, T0, 3, other)).equals(bytesOf(reference))).toBe(true);
    // Prepared parts are the record's own body digest.
    const one = prepareState('op/00001', before.get('op/00001'), 'sha384');
    expect(one.bodyDigest).toBe(prepareRecord({ kind: 'state', key: 'op/00001', value: before.get('op/00001') }, 'sha384').bodyDigest);
  });

  it('batches written while the draft is built (the delta) are in the snapshot exactly once, and the snapshot is byte for byte the one built wholly under the lock from the same journal', async () => {
    const h = await home();
    const store = storeOf(h);
    await store.open();
    await fill(store);
    for (let i = 0; i < 400; i += 1) expect(await store.commit({ put: { [`op/${String(i).padStart(4, '0')}`]: { v: 1, n: i, pad: 'q'.repeat(300) } } })).toEqual({ ok: true });
    await sinkAcked(store);
    dayLater(h);
    // The delta, written after the draft and before the write lock: changed, deleted and new keys, and an event.
    const delta = async (): Promise<void> => {
      expect(await store.commit({ put: { 'op/0001': { v: 1, n: 1, changed: true }, 'op/0002': null, 'op/new': { v: 1, n: -1 }, k: 99 } })).toEqual({ ok: true });
      const event = { v: 0, seq: 0, eventId: 'evt_delta', type: 'hold.created', holdId: 'hold_d', kind: 'call', status: 'pending', approverRole: 'finance', at: T0 };
      expect(await store.commit({ put: { 'outbox/evt_delta': event } })).toEqual({ ok: true });
    };
    const out = await store.compact({ eventsFloor: 0, checkpoints: true, anchoredSeq: null, fence: {}, afterDraft: delta });
    expect(out).toMatchObject({ done: true, keptFile: true });
    // Exactly once, with the delta's values.
    const snapshot: JournalRecord[] = [];
    await inspectJournal(join(h.dir, JOURNAL_FILE), createFileOps(), { onBatch: (b) => void snapshot.push(...b.records) });
    const states = snapshot.filter((r): r is Extract<JournalRecord, { kind: 'state' }> => r.kind === 'state');
    const count = (key: string) => states.filter((r) => r.key === key).length;
    expect([count('op/0001'), count('op/0002'), count('op/new'), count('k')]).toEqual([1, 0, 1, 1]);
    expect(states.find((r) => r.key === 'op/0001')!.value).toEqual({ v: 1, n: 1, changed: true });
    expect(states.find((r) => r.key === 'k')!.value).toBe(99);
    expect(snapshot.filter((r) => r.kind === 'event' && (r.event as unknown as { eventId: string }).eventId === 'evt_delta')).toHaveLength(1);
    // Byte for byte: the snapshot rebuilt from the kept file (the journal through the delta) by the reference path.
    const compaction = readCompactionRecord((await store.get(COMPACTION_KEY))!.value)!;
    const state = new Map<string, unknown>();
    const events: { seq: number; event: Record<string, unknown> }[] = [];
    const tally = new WritersTally();
    const kept = await inspectJournal(keptPath(h), createFileOps(), {
      onBatch: (b) => {
        tally.header(b.header.writer);
        for (const r of b.records) {
          if (r.kind === 'state') r.value === null ? state.delete(r.key) : state.set(r.key, r.value);
          else if (r.kind === 'event') {
            const { seq: _seq, ...event } = r.event as unknown as Record<string, unknown>;
            events.push({ seq: r.seq, event });
          } else if (r.kind === 'writer') tally.writer(r);
        }
      },
    });
    const restatement = snapshot[0]!;
    if (restatement.kind !== 'evidence') throw new Error('no restatement');
    const r = restatement.record as unknown as { ts: number; decisionId: string; policyHash: typeof POLICY };
    const replaced = { seq: kept.headSeq, hash: kept.head!, evidenceSeq: kept.evidenceSeq, evidenceHash: kept.evidenceHead! };
    const rebuilt = buildSnapshot({ state, events, writers: tally.record() }, { head: replaced, setting: SETTING, at: r.ts, policyHash: r.policyHash, decisionId: r.decisionId, eventsFloor: compaction.eventsFloor, kept: compaction.kept });
    const expected = bytesOf(sealSnapshot(rebuilt.records, replaced, SETTING, r.ts, 1));
    const onDisk = readFileSync(join(h.dir, JOURNAL_FILE)).subarray(0, expected.length);
    expect(onDisk.equals(expected)).toBe(true);
    expect(snapshot[0]).toMatchObject({ kind: 'evidence', record: { prev: kept.head, seq: kept.headSeq + 1 } });
    await store.close();
  }, 30_000);

  it('the draft yields to the event loop between slices, and a compaction that won\'t run drafts nothing', async () => {
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 0);
    const entries = Array.from({ length: 2_000 }, (_, i) => [`k${i}`, { pad: 'x'.repeat(2_000) }] as const);
    await draftSnapshot(entries, 'sha384', { sliceMs: 0 });
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(0);
    const h = await home();
    const store = storeOf(h);
    await store.open();
    await fill(store);
    let drafted = false;
    dayLater(h);
    await dutyOf(store, h, checkpointStore()).tick();
    expect(await store.compact({ eventsFloor: 0, checkpoints: true, anchoredSeq: null, fence: {}, afterDraft: async () => void (drafted = true) })).toEqual({ done: false, reason: 'kept_waiting' });
    expect(drafted).toBe(false);
    await store.close();
  });

  it('the writer\'s exclusive section runs its after-release step synchronously once the lock is released, and not when the body failed', async () => {
    const h = await home();
    const fileOps = createFileOps();
    const fd = await createFileDurably(fileOps, join(h.dir, 'x-journal'));
    let held = false;
    const lock = { acquire: async () => (held = true), release: () => void (held = false), contended: false, handoffWindowMs: 0 } as unknown as WriteLock;
    const w = new JournalWriter({ fileOps, fd, offset: 0, chain: JournalChain.empty(), lock, writer: 1, clock: createGateClock({ wall: () => T0 }) });
    const seen: unknown[] = [];
    expect(await w.exclusive(async () => 5, (result) => seen.push([result, held]))).toBe(5);
    expect(seen).toEqual([[5, false]]);
    await expect(w.exclusive(async () => { throw new Error('body'); }, () => seen.push('no'))).rejects.toThrow('body');
    expect(seen).toHaveLength(1);
    await fileOps.close(fd);
  });
});

// ─── op/ records (19-15 fix, CTO decisions 1–4) ──────────────────────────────

describe('operation records: deleted when they can\'t be read again, dropped when expired or orphaned', () => {
  const C1 = key('c1');
  const C2 = key('c2');
  const P1 = key('p1');
  const R1 = key('r1');
  const k1 = (): GateKeys => ({ content: ring(C1), principal: ring(P1), request: ring(R1) });
  const k2 = (): GateKeys => ({ content: ring(C2, [C1]), principal: ring(P1), request: ring(R1) });
  const opKeys = async (store: FileStateStore): Promise<string[]> => {
    const out: string[] = [];
    for await (const [k] of store.scan('op/')) out.push(k);
    return out;
  };

  it('a deleted operation record without a result is no deleted sealed data (no hourly trigger); one with a result, or a sealed request, is', async () => {
    const h = await home();
    const store = storeOf(h);
    await store.open();
    expect(await store.commit({ put: { 'op/plain': { v: 1, status: 'completed', result: null }, 'op/kept': { v: 1, status: 'completed', result: 'aes256gcm:k:AAAA' }, 'hold-request/x': 'sealed' } })).toEqual({ ok: true });
    h.clock.t += 1_000;
    expect(await store.commit({ put: { 'op/plain': null, 'op/missing': null } })).toEqual({ ok: true });
    expect(store.compactionStatus().sealedDeletedAt).toBeNull();
    h.clock.t += 1_000;
    expect(await store.commit({ put: { 'op/kept': null } })).toEqual({ ok: true });
    expect(store.compactionStatus().sealedDeletedAt).toBe(T0 + 2_000);
    await store.close();
    // Recovery reads the same: the first deletion of sealed data is the kept result's.
    const again = storeOf(h);
    await again.open();
    expect(again.compactionStatus().sealedDeletedAt).toBe(T0 + 2_000);
    expect(await again.commit({ put: { 'hold-request/x': null } })).toEqual({ ok: true });
    expect(again.compactionStatus().sealedDeletedAt).toBe(T0 + 2_000);
    await again.close();
  });

  it('compaction drops operation records past their retention; those within it, and those without one (a hold\'s executions), stay', () => {
    const state = new Map<string, unknown>([
      ['op/expired', { v: 1, status: 'completed', keepUntil: T0 - 1 }],
      ['op/now', { v: 1, status: 'failed', keepUntil: T0 }],
      ['op/within', { v: 1, status: 'completed', keepUntil: T0 + 1 }],
      ['op/execution', { v: 1, status: 'completed', keepUntil: null }],
      ['op/odd', 'not a record'],
    ]);
    const head = { seq: 9, hash: `sha384:${'a'.repeat(96)}` as const, evidenceSeq: 2, evidenceHash: `sha384:${'c'.repeat(96)}` as const };
    const snap = buildSnapshot(
      { state, events: [], writers: { v: 0, maxWriter: 1, generation: null, fingerprint: null } },
      { head, setting: SETTING, at: T0, policyHash: POLICY, decisionId: 'cp_o', eventsFloor: 0, kept: null },
    );
    const keys = snap.records.flatMap((r) => (r.kind === 'state' && r.key.startsWith('op/') ? [r.key] : []));
    expect(keys).toEqual(['op/execution', 'op/odd', 'op/within']);
  });

  it('a dead letter stays settleable after its caller\'s other calls left no records and compaction ran', async () => {
    const h = await home();
    const g = await startGate(h, { keys: k1() });
    const handle = await g.planHandle();
    // Calls under the plan that run at once (under the 10,000 threshold): settled, named by their decision IDs, no records left.
    for (const amount of [100, 200, 300]) {
      expect(textOf(await g.call(ALICE, 'issue_refund', { invoice_id: `inv-${amount}`, amount, plan_handle: handle }))).toBe('done issue_refund');
    }
    const holdId = await g.deadLetter();
    const dead = (await g.record(holdId))!;
    const execution = dead.executions.at(-1)!.opKey;
    expect(await opKeys(g.store)).toEqual([execution]);
    await compactNow(g.store, h);
    // The execution's record stays with its hold; the operator settles it.
    expect(await opKeys(g.store)).toEqual([execution]);
    expect(await g.act(OPS, holdId, { action: 'settle_done', resultRef: 'ref-1' } as never)).toMatchObject({ ok: true, status: 'completed' });
    await g.close();
  });

  it('an idempotent replay (_meta operation ID) reconciles within its retention, across a compaction too; the sweep counts only what is left for it (holds.operations)', async () => {
    const h = await home();
    const g = await startGate(h, { keys: k1() });
    const signal = new AbortController().signal;
    const named = () => g.gate.callTool(ALICE, 'deploy', { service: 'api' }, signal, { operationId: 'op-deploy-1' });
    expect(textOf(await named())).toBe('done deploy');
    expect(g.calls).toHaveLength(1);
    // A replay gets the recorded outcome: nothing runs again.
    expect(textOf(await named())).toBe('done deploy');
    expect(g.calls).toHaveLength(1);
    // An unnamed call leaves no record; the named one stays for its retention.
    expect(textOf(await g.call(ALICE, 'deploy', { service: 'web' }))).toBe('done deploy');
    expect(await opKeys(g.store)).toHaveLength(1);
    // A compaction within its retention (no clock change) keeps it.
    await sinkAcked(g.store);
    expect(await g.store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true });
    expect(await opKeys(g.store)).toHaveLength(1);
    expect(textOf(await named())).toBe('done deploy');
    expect(g.calls).toHaveLength(2);
    // Past its retention the sweep deletes it: one operation counted, where every settled call used to be.
    g.advance(24 * 3_600_000 + 1);
    expect(await g.sweep()).toMatchObject({ operations: 1 });
    expect(await opKeys(g.store)).toEqual([]);
    await g.close();
  });

  it('compaction a day later drops a named operation record past its retention by itself (no sweep runs here), and the journal reopens', async () => {
    const h = await home();
    let g = await startGate(h, { keys: k1() });
    const signal = new AbortController().signal;
    expect(textOf(await g.gate.callTool(ALICE, 'deploy', { service: 'api' }, signal, { operationId: 'op-deploy-2' }))).toBe('done deploy');
    expect(await opKeys(g.store)).toHaveLength(1);
    // The fixture's sweep timer is off: only the compaction (the daily trigger, a day later) can remove it.
    await compactNow(g.store, h);
    expect(await opKeys(g.store)).toEqual([]);
    await g.close();
    g = await startGate(h, { keys: k1() });
    expect(await opKeys(g.store)).toEqual([]);
    await g.close();
  });

  it('orphaned execution records: compaction drops a hold closed by a key switch together with its executions\' operation records', async () => {
    const h = await home();
    let g = await startGate(h, { keys: k1() });
    const handle = await g.planHandle();
    const holdId = await g.held('issue_refund', { invoice_id: 'inv-5', amount: 15_000, plan_handle: handle });
    expect(await g.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await g.settled();
    const record = (await g.record(holdId))!;
    expect(record.status).toBe('completed');
    const executions = record.executions.map((e) => e.opKey);
    expect(executions).toHaveLength(1);
    expect(await g.store.get(executions[0]!)).toBeDefined();
    await g.close();
    g = await startGate(h, { keys: k2() });
    await compactNow(g.store, h);
    // The final old-key hold is dropped (no lookup can reach it), and its execution's record with it.
    expect(await g.store.get(holdKeyOf(ring(C1), holdId))).toBeUndefined();
    expect(await g.store.get(executions[0]!)).toBeUndefined();
    await g.close();
  });
});

// ─── Item 5: the snapshot-relative size trigger (prepared for the board) ─────

describe('item 5: the size trigger compares the journal with its snapshot', () => {
  const KiB = 1024;
  const MiB = 1024 * KiB;
  /** Window keys in the loop test's live state: its snapshot must pass the larger scaled threshold, 400 KiB. */
  const LIVE_WINDOW_KEYS = 1_600;

  it('the rule in force, branch by branch: 100 MiB and twice the snapshot, at any time', () => {
    const at = T0;
    const s = (bytes: number, snapshotBytes = 0, over: Partial<CompactionStatus> = {}): CompactionStatus => ({
      bytes, startedAt: at, snapshotBytes, sealedDeletedAt: null, recordsSinceSnapshot: 10, ...over,
    });
    expect(COMPACT_AT_BYTES).toBe(100 * MiB);
    expect(SIZE_TRIGGER).toEqual({ atBytes: COMPACT_AT_BYTES, snapshotFactor: 2 });
    // Under 100 MiB: never by size, however long after, even a file that was 64 MiB (the former threshold) and twice its snapshot.
    expect(compactionDue(s(COMPACT_AT_BYTES - 1), at + SEALED_DATA_COMPACTION_MS - 1)).toBeNull();
    expect(compactionDue(s(64 * MiB, 32 * MiB), at)).toBeNull();
    // 100 MiB without a snapshot (a file never compacted): at once, no floor.
    expect(compactionDue(s(COMPACT_AT_BYTES), at)).toBe('size');
    // Twice the snapshot: at the threshold a 50 MiB snapshot is exactly half, enough; a byte of snapshot more isn't.
    expect(compactionDue(s(COMPACT_AT_BYTES, COMPACT_AT_BYTES / 2), at)).toBe('size');
    expect(compactionDue(s(COMPACT_AT_BYTES, COMPACT_AT_BYTES / 2 + 1), at)).toBeNull();
    expect(compactionDue(s(200 * MiB - 1, 100 * MiB), at)).toBeNull();
    expect(compactionDue(s(200 * MiB, 100 * MiB), at)).toBe('size');
    // The loop the old rule had: a snapshot past 64 MiB was due again at the next tick. Not now, however long after.
    expect(compactionDue(s(COMPACT_AT_BYTES + 4 * KiB, COMPACT_AT_BYTES), at + COMPACTION_INTERVAL_MS - 1)).toBeNull();
    // No cap: past 1 GiB the factor still applies.
    expect(compactionDue(s(1024 * MiB, 600 * MiB), at)).toBeNull();
    expect(compactionDue(s(1200 * MiB, 600 * MiB), at)).toBe('size');
    // Nothing written since the snapshot, or an empty journal: nothing is due.
    expect(compactionDue(s(1024 * MiB, 0, { recordsSinceSnapshot: 0 }), at)).toBeNull();
    expect(compactionDue(s(1024 * MiB, 0, { startedAt: null }), at)).toBeNull();
    // The hourly and daily triggers are as before: neither looks at the size rule's conditions (here a snapshot over
    // half the file, so not due by size).
    expect(compactionDue(s(COMPACT_AT_BYTES, 60 * MiB, { sealedDeletedAt: at }), at + SEALED_DATA_COMPACTION_MS - 1)).toBeNull();
    expect(compactionDue(s(COMPACT_AT_BYTES, 60 * MiB, { sealedDeletedAt: at }), at + SEALED_DATA_COMPACTION_MS)).toBe('sealed_data');
    expect(compactionDue(s(1_000, 900), at + COMPACTION_INTERVAL_MS)).toBe('daily');
    // Another size trigger (tests only) is used as given.
    expect(compactionDue(s(10, 5), at, { atBytes: 10, snapshotFactor: 2 })).toBe('size');
    expect(compactionDue(s(10, 6), at, { atBytes: 10, snapshotFactor: 2 })).toBeNull();
  });

  it('a compaction skipped for lack of free space is logged once when it starts, then at most once an hour of gate time while it lasts; a compaction that finds room ends it, and the next shortage is logged at once', async () => {
    const h = await home();
    const store = storeOf(h);
    await store.open();
    const ev = buildClockEvidence({ clock: { event: 'raised', wall: h.clock.t, highWater: h.clock.t + 6_000, stepMs: 6_000 }, policyHash: POLICY });
    expect(await store.commit({ put: { [evidenceKey(ev)]: ev, 'test/a': 1 } })).toEqual({ ok: true });
    await sinkAcked(store);
    let free = 0;
    const tight: CompactingStore = {
      catchUp: () => store.catchUp(), get: (k, o) => store.get(k, o), commit: (b) => store.commit(b),
      compactionStatus: () => store.compactionStatus(), compact: (o) => store.compact(o), deleteKeptFile: (seq) => store.deleteKeptFile(seq),
      freeBytes: async () => free,
    };
    const duty = createCompactionDuty({
      store: tight, deployment: DEPLOYMENT, subscribers: () => [], gateNow: () => store.clock.now(), policyHash: POLICY, timers: false,
      log: (line) => h.logs.push(line),
    });
    duty.start(handle());
    const lines = () => h.logs.filter((l) => l.startsWith('MCPack: warning: compaction is due but skipped'));
    // The daily trigger is due, and there is no room: skipped, and said once.
    dayLater(h);
    await duty.tick();
    expect(store.journalMetrics().compactions).toBe(0);
    expect(lines()).toEqual([compactionLowDiskLine(0, store.compactionStatus().bytes)]);
    // While it lasts: not again within the hour, then once more.
    h.clock.t += 5_000;
    await duty.tick();
    h.clock.t += LOW_DISK_WARNING_MS - 5_001;
    await duty.tick();
    expect(lines()).toHaveLength(1);
    h.clock.t += 1;
    await duty.tick();
    expect(lines()).toHaveLength(2);
    // Room again: the compaction runs.
    free = Number.MAX_SAFE_INTEGER;
    await duty.tick();
    expect(store.journalMetrics().compactions).toBe(1);
    expect(lines()).toHaveLength(2);
    // The next shortage is a new one: said at once, not an hour after the last line.
    free = 0;
    expect(await store.commit({ put: { 'test/b': 2 } })).toEqual({ ok: true });
    await sinkAcked(store);
    dayLater(h);
    await duty.tick();
    expect(lines()).toHaveLength(3);
    expect(store.journalMetrics().compactions).toBe(1);
    await store.close();
  });

  /** A duty over `store` whose compactions `compact` stands in for, a day after the last one, and the lines it logs. */
  async function failing(compact: (real: FileStateStore, o: CompactOptions) => Promise<CompactOutcome>, extra: Parameters<typeof storeOf>[1] = {}) {
    const h = await home();
    const store = storeOf(h, extra);
    await store.open();
    await fill(store);
    await sinkAcked(store);
    const stand: CompactingStore = {
      catchUp: () => store.catchUp(), get: (k, o) => store.get(k, o), commit: (b) => store.commit(b), compactionStatus: () => store.compactionStatus(),
      compact: (o) => compact(store, o), deleteKeptFile: (seq) => store.deleteKeptFile(seq), freeBytes: () => store.freeBytes(),
    };
    const lines: string[] = [];
    const duty = createCompactionDuty({ store: stand, deployment: DEPLOYMENT, subscribers: () => [], gateNow: () => store.clock.now(), policyHash: POLICY, timers: false, log: (line) => lines.push(line) });
    duty.start({ ...handle(), fenceRefused: () => undefined } as DutyHandle);
    dayLater(h);
    return { h, store, duty, lines };
  }

  it('a compaction that fails is logged at the first failure, then at most once an hour of gate time while it lasts; the first that succeeds says so once, and the next failure is logged at once', async () => {
    let error: Error | null = Object.assign(new Error('mk.leak'), { code: 'EACCES' });
    const { h, store, duty, lines } = await failing(async (real, o) => {
      if (error !== null) throw error;
      return real.compact(o);
    });
    const failed = compactionFailedLine(error);
    await duty.tick();
    expect(lines).toEqual([failed]);
    h.clock.t += 5_000;
    await duty.tick();
    h.clock.t += FAILED_WARNING_MS - 5_001;
    await duty.tick();
    expect(lines).toEqual([failed]);
    h.clock.t += 1;
    await duty.tick();
    expect(lines).toEqual([failed, failed]);
    const again = error;
    error = null;
    await duty.tick();
    expect(store.journalMetrics().compactions).toBe(1);
    expect(lines).toEqual([failed, failed, COMPACTED_AGAIN_LINE]);
    // A day on: a compaction with no failure before it says nothing, and a new failure is said at once.
    for (const [n, next] of [[2, null], [2, again]] as const) {
      error = next;
      expect(await store.commit({ put: { 'test/more': n } })).toEqual({ ok: true });
      await sinkAcked(store);
      dayLater(h);
      await duty.tick();
      expect(store.journalMetrics().compactions).toBe(n);
    }
    expect(lines).toEqual([failed, failed, COMPACTED_AGAIN_LINE, failed]);
    await store.close();
  });

  it('over the real store: a kept file that can\'t be linked is logged with its code, and the next look compacts', async () => {
    const fault = faultFs();
    const { store, duty, lines } = await failing((real, o) => real.compact(o), { fileOps: createFileOps(fault.raw) });
    fault.fail('link', 'EACCES');
    await duty.tick();
    expect(lines).toEqual([expect.stringMatching(/^MCPack: warning: the journal couldn't be compacted \(EACCES\)\. /)]);
    await duty.tick();
    expect([store.journalMetrics().compactions, lines.length, lines[1]]).toEqual([1, 2, COMPACTED_AGAIN_LINE]);
    await store.close();
  });

  it.each(['lost_duty', 'nothing', 'kept_waiting', 'unavailable'] as const)('a compaction that ends as %s is no failure: no line, before or after one', async (reason) => {
    let outcome: CompactOutcome | null = { done: false, reason };
    const { store, duty, lines } = await failing(async () => {
      if (outcome === null) throw new Error('mk.leak');
      return outcome;
    });
    await duty.tick();
    expect(lines).toEqual([]);
    outcome = null;
    await duty.tick();
    outcome = { done: false, reason };
    await duty.tick();
    expect(lines).toEqual([compactionFailedLine(undefined)]);
    await store.close();
  });

  it('a compaction that fails while the duty stops (lost, or a shutdown) logs nothing', async () => {
    let fail: ((error: Error) => void) | undefined;
    const { store, duty, lines } = await failing(() => new Promise((_, reject) => void (fail = reject)));
    const tick = duty.tick();
    await vi.waitFor(() => expect(fail).toBeDefined());
    const stopped = duty.stop('lost');
    fail!(new Error('mk.leak'));
    await Promise.all([tick, stopped]);
    expect(lines).toEqual([]);
    await store.close();
  });

  it('the failed-compaction lines [DOCUMENTED]: the reason is a chain rule, a file error\'s code or "internal error", never a key, an ID, a path or stored data', () => {
    const mark = 'mk.leak';
    const line = (why: string): string =>
      `MCPack: warning: the journal couldn't be compacted (${why}). It keeps growing, and deleted data stays in the file until a compaction succeeds; MCPack keeps trying. See docs/journal.md (compaction).`;
    const failure = (code: string) => new JournalFailedError({ op: 'fsync', code, message: `${mark} /${mark}/journal` });
    const cases: [unknown, string][] = [
      [new JournalChainError({ kind: 'tag', seq: 4_242, detail: `has a hash tag at seq 4242 (${mark})` }), 'chain rule tag'],
      [new JournalChainError({ kind: 'carried', seq: 4_242, detail: mark }), 'chain rule carried'],
      [Object.assign(new Error(`ENOSPC: ${mark}, open '/${mark}/journal.compact.tmp'`), { code: 'ENOSPC', path: `/${mark}` }), 'ENOSPC'],
      [failure('EIO'), 'EIO'],
      ...[failure(mark), Object.assign(new Error(mark), { code: mark, name: mark }), Object.assign(new Error(mark), { code: 5 }), new Error(mark), mark, undefined].map((e): [unknown, string] => [e, 'internal error']),
    ];
    for (const [error, why] of cases) expect(compactionFailedLine(error)).toBe(line(why));
    expect(cases.map(([error]) => compactionFailedLine(error)).join('\n')).not.toMatch(/mk\.leak|4242/);
    expect(COMPACTED_AGAIN_LINE).toBe('MCPack: the journal is compacted again.');
  });

  it('the low-disk line [DOCUMENTED]: free space, the journal\'s size, the 128 MiB compaction needs beyond it, the 64 MiB under which calls are refused, what to do, and how often it repeats', () => {
    expect(compactionLowDiskLine(5 * MiB, 200 * MiB)).toBe(
      "MCPack: warning: compaction is due but skipped: the journal's filesystem has 5 MiB free, and compaction needs the journal's size " +
        "(200 MiB) plus 128 MiB. The journal keeps growing until there is room; with under 64 MiB free, gated calls are refused. " +
        'Free some space or move the journal to a larger disk. This warning repeats at most once an hour while it lasts.',
    );
    expect(compactionLowDiskLine(12.34 * MiB, 101.5 * MiB)).toContain('has 12.3 MiB free');
    expect(compactionLowDiskLine(12.34 * MiB, 101.5 * MiB)).toContain('size (101.5 MiB)');
  });

  it('the store reports its file\'s snapshot size: 0 before any compaction, the snapshot\'s bytes after, in the compacting copy, in another copy that reloads, and after a restart', async () => {
    const h = await home();
    const locks = memoryLocks();
    const a = storeOf(h, { locks });
    await a.open();
    const b = storeOf(h, { locks });
    await b.open();
    expect(a.compactionStatus().snapshotBytes).toBe(0);
    const ev = buildClockEvidence({ clock: { event: 'raised', wall: h.clock.t, highWater: h.clock.t + 6_000, stepMs: 6_000 }, policyHash: POLICY });
    const put: Record<string, unknown> = { [evidenceKey(ev)]: ev };
    for (let i = 0; i < 200; i += 1) put[`usage/${tag('k1', i.toString(16).padStart(2, '0'))}`] = { v: 1, buckets: [[T0, 1, i]], windowSeconds: 86_400 };
    expect(await a.commit({ put })).toEqual({ ok: true });
    // A file never compacted starts with no snapshot, however much is in it.
    expect(a.compactionStatus().snapshotBytes).toBe(0);
    await sinkAcked(a);
    const out = await a.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} });
    expect(out).toMatchObject({ done: true, keptFile: false });
    const size = statSync(join(h.dir, JOURNAL_FILE)).size;
    expect(a.compactionStatus()).toMatchObject({ bytes: size, snapshotBytes: size, recordsSinceSnapshot: 0 });
    expect(size).toBe((out as { bytes: number }).bytes);
    // Later batches add to the file, not to its snapshot.
    expect(await a.commit({ put: { 'test/after': 1 } })).toEqual({ ok: true });
    expect(a.compactionStatus().bytes).toBeGreaterThan(size);
    expect(a.compactionStatus().snapshotBytes).toBe(size);
    // Another copy reloads the new file and reads the same; so does a restart.
    await b.catchUp();
    expect(b.compactionStatus()).toMatchObject({ snapshotBytes: size, bytes: a.compactionStatus().bytes });
    await b.close();
    await a.close();
    const c = storeOf(h);
    await c.open();
    expect(c.compactionStatus().snapshotBytes).toBe(size);
    await c.close();
  });

  it('no compaction loop with a live state past the size threshold: the old rule compacts at every look; the rule in force only at twice the snapshot', async () => {
    // The rule's threshold scaled down 256 times, from the constant, so the test writes little: 400 KiB (100 MiB / 256)
    // and twice the snapshot. The old rule is the same threshold alone.
    const SCALE = 256;
    const inForce: SizeTrigger = { atBytes: SIZE_TRIGGER.atBytes / SCALE, snapshotFactor: SIZE_TRIGGER.snapshotFactor };
    const old: SizeTrigger = { atBytes: inForce.atBytes, snapshotFactor: 0 };
    expect(inForce).toEqual({ atBytes: 400 * KiB, snapshotFactor: 2 });
    const LIVE_KEYS = LIVE_WINDOW_KEYS;
    const TICK_MS = 60_000;
    const windowKey = (i: number) => `usage/${tag('k1', (i % 256).toString(16).padStart(2, '0'))}${i >= 256 ? `/${i}` : ''}`;
    /** A deployment whose live state is LIVE_KEYS per-target window keys, a snapshot past the scaled threshold. */
    const start = async (rule: SizeTrigger) => {
      const h = await home();
      const store = storeOf(h);
      await store.open();
      const ev = buildClockEvidence({ clock: { event: 'raised', wall: h.clock.t, highWater: h.clock.t + 6_000, stepMs: 6_000 }, policyHash: POLICY });
      expect(await store.commit({ put: { [evidenceKey(ev)]: ev } })).toEqual({ ok: true });
      for (let first = 0; first < LIVE_KEYS; first += 100) {
        const put: Record<string, unknown> = {};
        for (let i = first; i < first + 100; i += 1) put[windowKey(i)] = { v: 1, buckets: [[T0, 1, i]], windowSeconds: 86_400 };
        expect(await store.commit({ put })).toEqual({ ok: true });
      }
      await sinkAcked(store);
      // The first compaction: by size (the file has never been compacted, so it has no snapshot to be twice of).
      const duty = dutyOf(store, h, undefined, [], rule);
      await duty.tick();
      expect(store.journalMetrics().compactions).toBe(1);
      expect(store.compactionStatus().snapshotBytes).toBeGreaterThan(inForce.atBytes);
      // The sink takes the restatement's checkpoint, the only evidence since, so the next kept file can go at once.
      await sinkAcked(store);
      return { h, store, duty };
    };
    /**
     * One look of the duty after a minute of steady traffic (`perTick` windows rewritten); the sink catches up after a
     * compaction. Returns what the duty saw, whether it compacted, and every byte appended since the last look.
     */
    const tickWith = async (t: { h: JournalHome; store: FileStateStore; duty: CompactionDuty }, n: number, perTick = 10) => {
      const startBytes = t.store.compactionStatus().bytes;
      t.h.clock.t += TICK_MS;
      const put: Record<string, unknown> = {};
      for (let i = 0; i < perTick; i += 1) put[windowKey((n * perTick + i) % LIVE_KEYS)] = { v: 1, buckets: [[t.h.clock.t, 2, n]], windowSeconds: 86_400 };
      expect(await t.store.commit({ put })).toEqual({ ok: true });
      const before = t.store.compactionStatus();
      const count = t.store.journalMetrics().compactions;
      await t.duty.tick();
      expect(existsSync(keptPath(t.h))).toBe(false);
      const compacted = t.store.journalMetrics().compactions > count;
      let appended = before.bytes - startBytes;
      if (compacted) {
        const after = t.store.compactionStatus().bytes;
        await sinkAcked(t.store);
        appended += t.store.compactionStatus().bytes - after;
      }
      return { compacted, before, at: t.h.clock.t, appended };
    };
    /** The rule, written out: what each look must do. */
    const due = (rule: SizeTrigger, b: CompactionStatus): boolean => b.bytes >= rule.atBytes && b.bytes >= rule.snapshotFactor * b.snapshotBytes;
    /**
     * An hour of traffic (60 looks of the duty, a minute apart): 30 minutes at 60 windows a minute, then 30 at 200.
     * Each look must do what the rule says; returns the compactions, the looks the factor held back, and the bytes
     * written.
     */
    const hour = async (rule: SizeTrigger) => {
      const t = await start(rule);
      let count = 0;
      let heldByFactor = 0;
      const snapshots: number[] = [t.store.compactionStatus().snapshotBytes];
      let grown = 0;
      let largestLook = 0;
      for (let n = 0; n < 60; n += 1) {
        const tick = await tickWith(t, n, n < 30 ? 60 : 200);
        grown += tick.appended;
        largestLook = Math.max(largestLook, tick.appended);
        expect(tick.compacted).toBe(due(rule, tick.before));
        if (tick.compacted) {
          count += 1;
          snapshots.push(t.store.compactionStatus().snapshotBytes);
        } else heldByFactor += 1;
      }
      // From the rule: each compaction needs at least max(threshold - S, S) bytes written since its snapshot S, and at
      // most max(threshold, 2S) - S plus one look's writes.
      const sMin = Math.min(...snapshots);
      const sMax = Math.max(...snapshots);
      const leastPerCompaction = Math.max(rule.atBytes - sMax, sMin);
      const mostPerCompaction = Math.max(rule.atBytes, rule.snapshotFactor * sMax) - sMin + largestLook;
      expect(count).toBeLessThanOrEqual(Math.floor(grown / leastPerCompaction));
      return { t, heldByFactor, count, grown, mostPerCompaction };
    };

    // The old rule: the snapshot alone is past the threshold, so every look compacts.
    const before = await start(old);
    for (let n = 0; n < 6; n += 1) expect((await tickWith(before, n)).compacted).toBe(true);
    expect(before.store.journalMetrics().compactions).toBe(7);
    await before.store.close();

    // The rule in force: only once as much has been written since the snapshot as it holds, so as many compactions
    // as the bytes written pay for (from the rule, both ways), never one a look.
    const a = await hour(inForce);
    expect(a.heldByFactor).toBeGreaterThan(0);
    expect(a.count).toBeGreaterThanOrEqual(Math.ceil(a.grown / a.mostPerCompaction - 1));
    expect(a.count).toBeGreaterThan(0);
    expect(a.count).toBeLessThan(60 / 4);
    await a.t.store.close();
  }, 60_000);
});

// ─── Item 5: snapshotBytes at the edges (from the independent review) ────────

/**
 * Ported from the independent review of `prep/19-compaction-trigger` (Gemini 4 Neon, stage 2, 2026-12-10:
 * `review/test-stage2-trigger.ts`, T1 to T4), adapted to this file's helpers. They cover what the tests above
 * didn't: a snapshot of several batches, a torn tail right after a compaction, the kept file settled and a live
 * state that shrinks, and the duty moving to a copy that hasn't caught up.
 */
describe('item 5: snapshotBytes at the edges (the independent review\'s T1 to T4)', () => {
  const KiB = 1024;
  const MiB = 1024 * KiB;
  /** About `targetBytes` of live state in records of about 10 KiB, 40 to a commit (about 400 KiB, well under a batch). */
  const writeLive = async (store: FileStateStore, targetBytes: number, prefix: string): Promise<string[]> => {
    const pad = 'x'.repeat(10_000);
    const count = Math.max(1, Math.ceil(targetBytes / 10_400));
    const keys: string[] = [];
    for (let i = 0; i < count; i += 40) {
      const put: Record<string, unknown> = {};
      for (let j = i; j < Math.min(count, i + 40); j += 1) {
        const k = `${prefix}/${j.toString().padStart(6, '0')}`;
        keys.push(k);
        put[k] = { v: 0, pad, idx: j };
      }
      expect(await store.commit({ put })).toEqual({ ok: true });
    }
    return keys;
  };
  const evidenceIn = async (store: FileStateStore, h: JournalHome): Promise<void> => {
    const ev = buildClockEvidence({ clock: { event: 'raised', wall: h.clock.t, highWater: h.clock.t + 5_000, stepMs: 5_000 }, policyHash: POLICY });
    expect(await store.commit({ put: { [evidenceKey(ev)]: ev } })).toEqual({ ok: true });
  };
  const compactOnce = (store: FileStateStore) => store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} });
  /** The threshold scaled down 256 times, as in the loop test above. */
  const scaled: SizeTrigger = { atBytes: SIZE_TRIGGER.atBytes / 256, snapshotFactor: SIZE_TRIGGER.snapshotFactor };

  it('T1: a snapshot of several batches (over the 4 MiB batch payload) has its exact size in the compacting copy, after later batches, in a copy that reloads and writes, and after a restart', async () => {
    const h = await home();
    const locks = memoryLocks();
    const a = storeOf(h, { locks });
    await a.open();
    const b = storeOf(h, { locks });
    await b.open();
    await writeLive(a, 6 * MiB, 'live/mb');
    await evidenceIn(a, h);
    await sinkAcked(a);
    expect(a.compactionStatus().snapshotBytes).toBe(0);
    expect(await compactOnce(a)).toMatchObject({ done: true });
    const size = statSync(join(h.dir, JOURNAL_FILE)).size;
    expect(size).toBeGreaterThan(5 * MiB);
    expect(a.compactionStatus()).toMatchObject({ snapshotBytes: size, bytes: size, recordsSinceSnapshot: 0 });
    // Later batches on A.
    expect(await a.commit({ put: { 'live/post1': { v: 0, n: 1 } } })).toEqual({ ok: true });
    expect(await a.commit({ put: { 'live/post2': { v: 0, n: 2 } } })).toEqual({ ok: true });
    expect(a.compactionStatus().snapshotBytes).toBe(size);
    expect(a.compactionStatus().bytes).toBeGreaterThan(size);
    // B reloads the snapshot and the later batches, then writes one of its own.
    await b.catchUp();
    expect(b.compactionStatus()).toMatchObject({ snapshotBytes: size, bytes: a.compactionStatus().bytes });
    expect(await b.commit({ put: { 'live/post3': { v: 0, n: 3 } } })).toEqual({ ok: true });
    expect(b.compactionStatus().snapshotBytes).toBe(size);
    await b.close();
    await a.close();
    // A restart: the same, its writer record after the snapshot.
    const c = storeOf(h);
    await c.open();
    expect(c.compactionStatus().snapshotBytes).toBe(size);
    expect(c.compactionStatus().bytes).toBeGreaterThan(size);
    await c.close();
  });

  it('T2: a torn tail right after a compaction of several batches: the reopen repairs it and still reports the snapshot\'s exact size', async () => {
    const h = await home();
    const a = storeOf(h);
    await a.open();
    await writeLive(a, 5 * MiB, 'live/torn');
    await evidenceIn(a, h);
    await sinkAcked(a);
    expect(await compactOnce(a)).toMatchObject({ done: true });
    const size = statSync(join(h.dir, JOURNAL_FILE)).size;
    await a.close();
    // A crash left 512 bytes of a batch that never completed.
    appendFileSync(join(h.dir, JOURNAL_FILE), Buffer.alloc(512, 0xaa));
    expect(statSync(join(h.dir, JOURNAL_FILE)).size).toBe(size + 512);
    const b = storeOf(h);
    await b.open();
    const status = b.compactionStatus();
    expect(status.snapshotBytes).toBe(size);
    expect(status.bytes).toBeGreaterThan(size);
    expect(status.recordsSinceSnapshot).toBeGreaterThan(0);
    await b.close();
  });

  it('T3: settling the kept file (a record written after the snapshot) leaves the snapshot\'s size alone; after the live state shrinks, the next compaction reports the smaller size, and so does a restart', async () => {
    const h = await home();
    const a = storeOf(h);
    await a.open();
    // Evidence the sink hasn't acknowledged: the first compaction keeps the replaced file.
    await evidenceIn(a, h);
    const keys = await writeLive(a, 1.2 * MiB, 'live/shrink');
    const first = await compactOnce(a);
    expect(first).toMatchObject({ done: true, keptFile: true });
    const snap1 = statSync(join(h.dir, JOURNAL_FILE)).size;
    expect(a.compactionStatus().snapshotBytes).toBe(snap1);
    // The sink acknowledges; the duty's next look settles the kept file (mcpack/compaction rewritten after the snapshot).
    await sinkAcked(a);
    const duty = dutyOf(a, h, undefined, [], scaled);
    await duty.tick();
    expect(existsSync(keptPath(h))).toBe(false);
    expect(a.compactionStatus().snapshotBytes).toBe(snap1);
    expect(a.compactionStatus().recordsSinceSnapshot).toBeGreaterThan(0);
    // 90% of the live state goes, and one key is rewritten until the file is twice the first snapshot.
    const gone = keys.slice(0, Math.floor(keys.length * 0.9));
    for (let i = 0; i < gone.length; i += 50) {
      const put: Record<string, null> = {};
      for (const k of gone.slice(i, i + 50)) put[k] = null;
      expect(await a.commit({ put })).toEqual({ ok: true });
    }
    for (let round = 0; a.compactionStatus().bytes < 2 * snap1; round += 1) {
      expect(await a.commit({ put: { 'live/churn': { v: 0, round, pad: 'y'.repeat(10_000) } } })).toEqual({ ok: true });
    }
    await sinkAcked(a);
    await duty.tick();
    expect(a.journalMetrics().compactions).toBe(2);
    const snap2 = statSync(join(h.dir, JOURNAL_FILE)).size;
    expect(snap2).toBeLessThan(snap1 / 3);
    expect(a.compactionStatus().snapshotBytes).toBe(snap2);
    await a.close();
    const b = storeOf(h);
    await b.open();
    expect(b.compactionStatus().snapshotBytes).toBe(snap2);
    await b.close();
  });

  it('T4: the duty moving to a copy that hasn\'t caught up: its first look catches up, learns the snapshot\'s size and doesn\'t compact early; it compacts once the file is twice the snapshot', async () => {
    const h = await home();
    const locks = memoryLocks();
    const a = storeOf(h, { locks });
    await a.open();
    const b = storeOf(h, { locks });
    await b.open();
    // A compacts 600 KiB of live state (past the scaled 400 KiB), then writes 200 KiB more: past the threshold, under twice.
    await writeLive(a, 600 * KiB, 'live/failover');
    await evidenceIn(a, h);
    await sinkAcked(a);
    expect(await compactOnce(a)).toMatchObject({ done: true });
    const size = statSync(join(h.dir, JOURNAL_FILE)).size;
    await writeLive(a, 200 * KiB, 'live/extra');
    expect(a.compactionStatus().bytes).toBeGreaterThan(scaled.atBytes);
    expect(a.compactionStatus().bytes).toBeLessThan(2 * size);
    // B hasn't caught up: it still sees no snapshot. Its duty's look catches up first.
    expect(b.compactionStatus().snapshotBytes).toBe(0);
    const duty = dutyOf(b, h, undefined, [], scaled);
    await duty.tick();
    expect(b.compactionStatus().snapshotBytes).toBe(size);
    expect(b.journalMetrics().compactions).toBe(0);
    // A writes past twice the snapshot; B's next look compacts.
    while (statSync(join(h.dir, JOURNAL_FILE)).size < 2 * size + 20 * KiB) {
      // Ten records a commit: each commit is one flush, and on a slow disk forty flushes are most of a minute.
      const put = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`live/churn${i}`, { v: 0, pad: 'z'.repeat(10_000) }]));
      expect(await a.commit({ put })).toEqual({ ok: true });
    }
    await duty.tick();
    expect(b.journalMetrics().compactions).toBe(1);
    await b.close();
    await a.close();
  }, 180_000);
});

describe('carry 28 (20-10): the compaction duty reports a commit refused on its fence', () => {
  const KEY = dutyKey('compaction');

  /** Two copies on one journal; B's claim of the compaction duty is in the journal, under version `claimed`. */
  async function twoCopies(): Promise<{ h: JournalHome; a: FileStateStore; b: FileStateStore; claimed: number }> {
    const h = await home();
    const locks = memoryLocks();
    const a = storeOf(h, { locks });
    await a.open();
    const b = storeOf(h, { locks });
    await b.open();
    expect(await b.commit({ expect: { [KEY]: 0 }, put: { [KEY]: { v: 0, epoch: 1, writer: b.writerNumber, at: T0 } } })).toEqual({ ok: true });
    return { h, a, b, claimed: (await b.get(KEY))!.version };
  }

  /** `store` as the compaction duty sees it, with `overrides` in place of its own methods. */
  function through(store: FileStateStore, overrides: Partial<CompactingStore> = {}): CompactingStore {
    return {
      get: (k, opts) => store.get(k, opts),
      commit: (batch) => store.commit(batch),
      catchUp: () => store.catchUp(),
      compactionStatus: () => store.compactionStatus(),
      compact: (o) => store.compact(o),
      deleteKeptFile: (seq) => store.deleteKeptFile(seq),
      freeBytes: () => store.freeBytes(),
      ...overrides,
    };
  }

  /**
   * B's compaction duty, held under the fence `version()` names (renewing it is duties.ts's re-read; here the test
   * moves it). Every fence the work reports refused is in `reports`.
   */
  function reportingDuty(b: FileStateStore, h: JournalHome, version: () => number, store: CompactingStore = through(b)) {
    const reports: Readonly<Record<string, number>>[] = [];
    const duty = createCompactionDuty({
      store,
      deployment: DEPLOYMENT,
      subscribers: () => [],
      gateNow: () => b.clock.now(),
      policyHash: POLICY,
      timers: false,
      log: (line) => h.logs.push(line),
    });
    duty.start({ fence: () => ({ [KEY]: version() }), fenceRefused: (fence: Readonly<Record<string, number>>) => void reports.push(fence) } as unknown as DutyHandle);
    return { duty, reports };
  }

  it('settling the kept file: a commit refused on the fence (another copy\'s compaction restated the duty\'s record) is reported once, with that fence; the kept file waits; under the renewed fence it settles, reporting nothing', async () => {
    const { h, a, b, claimed } = await twoCopies();
    // A compacts with evidence the sink hasn't acknowledged: a kept file, and B's duty record restated.
    await fill(a);
    dayLater(h);
    await dutyOf(a, h).tick();
    expect(existsSync(keptPath(h))).toBe(true);
    await sinkAcked(b);
    const restated = (await b.get(KEY))!.version;
    expect(restated).not.toBe(claimed);
    let fence = claimed;
    const { duty, reports } = reportingDuty(b, h, () => fence);
    await duty.tick();
    expect(reports).toEqual([{ [KEY]: claimed }]);
    expect(existsSync(keptPath(h))).toBe(true);
    expect(readCompactionRecord((await b.get(COMPACTION_KEY))!.value)!.kept).not.toBeNull();
    // The duty renews its fence (the re-read in duties.ts); the next look settles the kept file.
    fence = restated;
    await duty.tick();
    expect(existsSync(keptPath(h))).toBe(false);
    expect(reports).toHaveLength(1);
    await a.close();
    await b.close();
  });

  it('a settle commit refused on another key (another copy settled the kept file between the read and the commit) is not reported', async () => {
    const { h, a, b } = await twoCopies();
    await fill(a);
    dayLater(h);
    await dutyOf(a, h).tick();
    await sinkAcked(b);
    const current = (await b.get(KEY))!.version;
    let raced = false;
    const racing = through(b, {
      commit: async (batch) => {
        // A settles first: B's commit then expects a compaction record that has changed.
        await dutyOf(a, h).tick();
        raced = true;
        const result = await b.commit(batch);
        expect(result).toEqual({ ok: false, conflict: `version:${COMPACTION_KEY}` });
        return result;
      },
    });
    const { duty, reports } = reportingDuty(b, h, () => current, racing);
    await duty.tick();
    expect(raced).toBe(true);
    expect(reports).toEqual([]);
    expect(existsSync(keptPath(h))).toBe(false);
    await a.close();
    await b.close();
  });

  it('the compaction itself: refused on the fence (lost_duty) is reported once, with that fence; kept_waiting and nothing are not; under the renewed fence it compacts', async () => {
    const { h, a, b, claimed } = await twoCopies();
    // A compacts with the sink caught up: no kept file, and B's duty record restated.
    await fill(a);
    await sinkAcked(a);
    dayLater(h);
    await dutyOf(a, h).tick();
    expect(a.journalMetrics().compactions).toBe(1);
    expect(existsSync(keptPath(h))).toBe(false);
    // B writes after the snapshot and a day passes: B's look finds a compaction due, and asks for it under its fence.
    expect(await b.commit({ put: { k: 3 } })).toEqual({ ok: true });
    dayLater(h);
    for (const reason of ['kept_waiting', 'nothing'] as const) {
      const refused = reportingDuty(b, h, () => claimed, through(b, { compact: async () => ({ done: false, reason }) }));
      await refused.duty.tick();
      expect(refused.reports).toEqual([]);
    }
    let fence = claimed;
    const { duty, reports } = reportingDuty(b, h, () => fence);
    await duty.tick();
    expect(reports).toEqual([{ [KEY]: claimed }]);
    expect(b.journalMetrics().compactions).toBe(0);
    fence = (await b.get(KEY))!.version;
    await duty.tick();
    expect(b.journalMetrics().compactions).toBe(1);
    expect(reports).toHaveLength(1);
    await a.close();
    await b.close();
  });
});

// ─── 21A-18: admission records across a content-key switch ───────────────────

describe('21A-18: compaction and admission records under a retired content key', () => {
  const K2: HashSetting = Object.freeze({ ...SETTING, contentKeyId: 'k2' });
  /** A person's record after a refused declaration: a token taken, nothing listed. */
  const refused = { open: [], holds: [], rate: { tokens: 1, at: T0 }, aboveCap: [], unused: [] };
  const listed = { open: [], holds: [T0 + 3_600_000], rate: { tokens: 1, at: T0 }, aboveCap: [], unused: [] };
  const UNCARRIED = [`admission/user/${tag('k1', 'a1')}`, `admission/watch/user/${tag('k1', 'b2')}`];
  const CARRIED = `admission/user/${tag('k1', 'c3')}`;
  const NEW_KEY = `admission/user/${tag('k2', 'd4')}`;

  /** Opens the journal as a copy under `setting`, its checkpoints through the checkpoint store `cps`. */
  async function reopenAs(h: JournalHome, cps: CheckpointStore, setting: HashSetting, extra: Partial<Parameters<typeof createFileStateStore>[0]> = {}): Promise<FileStateStore> {
    const anchor = await readStartupAnchor({ store: cps, deployment: DEPLOYMENT, declared: true });
    const store = storeOf(h, { setting, startupCheck: anchor, ...extra });
    await store.open();
    await anchor.extend({ commit: (put) => store.commit({ put }), journalPath: join(h.dir, JOURNAL_FILE), fileOps: createFileOps(), gateNow: () => T0 });
    return store;
  }

  /** A journal with two refused declarations and one listed record under k1 and one under k2; switched k1 to k2, copy still open. */
  async function switched(): Promise<{ h: JournalHome; cps: ReturnType<typeof checkpointStore>; store: FileStateStore }> {
    const h = await home();
    const cps = checkpointStore();
    const first = await reopenAs(h, cps, SETTING);
    expect(await first.commit({ put: { [UNCARRIED[0]!]: refused, [UNCARRIED[1]!]: refused, [CARRIED]: listed, 'admission/deployment': { buckets: {} } } })).toEqual({ ok: true });
    await first.close();
    const sw = storeOf(h, { setting: K2 });
    await sw.open({ switching: true });
    expect(await runStartupSwitch(sw, { now: () => T0 })).toMatchObject({ carried: 1 });
    await sw.writeWriterRecord();
    expect(await sw.commit({ put: { [NEW_KEY]: refused } })).toEqual({ ok: true });
    return { h, cps, store: sw };
  }

  it('a refused declaration, a switch, a compaction and a reopen: the record the carried list does not name is dropped (a watch record too), the listed one kept, the journal verifies', async () => {
    const { h, cps, store } = await switched();
    const carried = (await store.get<{ items: Record<string, unknown> }>(CARRIED_KEY))!.value.items;
    expect(Object.keys(carried).filter((k) => k.startsWith('admission/'))).toEqual([CARRIED]);
    await sinkAcked(store);
    dayLater(h);
    await dutyOf(store, h, cps).tick();
    expect(readCompactionRecord((await store.get(COMPACTION_KEY))?.value)).toBeDefined();
    for (const gone of UNCARRIED) expect(await store.get(gone)).toBeUndefined();
    for (const kept of [CARRIED, NEW_KEY, 'admission/deployment']) expect(await store.get(kept)).toBeDefined();
    await store.close();
    expect((await inspectJournal(join(h.dir, JOURNAL_FILE), createFileOps())).damage).toBeNull();
    // Reopened: the kept file reproduces the snapshot (checkBeforeJournal), and the state is as compacted.
    const again = await reopenAs(h, cps, K2);
    expect(await again.get(UNCARRIED[0]!)).toBeUndefined();
    expect((await again.get(CARRIED))?.value).toEqual(listed);
    await again.close();
  });

  it('checkBeforeJournal passes after two compactions by different copies and after a restart under another policy (other admission limits)', async () => {
    const { h, cps, store } = await switched();
    await sinkAcked(store);
    dayLater(h);
    await dutyOf(store, h, cps).tick();
    await store.close();
    // A second copy compacts again (the first snapshot's records are restated and the carried list is now short).
    const second = await reopenAs(h, cps, K2);
    await sinkAcked(second);
    dayLater(h);
    await dutyOf(second, h, cps).tick();
    expect(await second.get(CARRIED)).toBeDefined();
    await second.close();
    // Restarted under another policy hash, as after a rulebook change: the rule reads the state, not the limits.
    const other = await reopenAs(h, cps, K2, { policyHash: `sha384:${'5c'.repeat(48)}` });
    expect(await other.get(CARRIED)).toBeDefined();
    expect(await other.get(UNCARRIED[1]!)).toBeUndefined();
    await other.close();
    expect((await inspectJournal(join(h.dir, JOURNAL_FILE), createFileOps())).damage).toBeNull();
  });

  it('the snapshot keeps every old-key admission record the carried list names, drops those it does not, and leaves the active key\'s and the deployment record', () => {
    const named = `admission/user/${tag('k0')}`;
    const unnamed = `admission/user/${tag('k0', '8d')}`;
    const watch = `admission/watch/user/${tag('k0', '9e')}`;
    const state = new Map<string, unknown>([
      [CARRIED_KEY, { v: 0, items: { [named]: { alg: 'sha384', contentKeyId: 'k0', principalKeyId: 'p1' } } }],
      [named, listed],
      [unnamed, refused],
      [watch, refused],
      [`admission/user/${tag('k1')}`, refused],
      ['admission/deployment', { buckets: {} }],
    ]);
    const head = { seq: 20, hash: `sha384:${'a'.repeat(96)}` as const, evidenceSeq: 3, evidenceHash: `sha384:${'c'.repeat(96)}` as const };
    const snap = buildSnapshot(
      { state, events: [], writers: { v: 0, maxWriter: 1, generation: null, fingerprint: null } },
      { head, setting: SETTING, at: T0, policyHash: POLICY, decisionId: 'cp_a', eventsFloor: 0, kept: null },
    );
    const keys = snap.records.flatMap((r) => (r.kind === 'state' ? [r.key] : []));
    expect(keys).toEqual(expect.arrayContaining([named, `admission/user/${tag('k1')}`, 'admission/deployment', CARRIED_KEY]));
    expect(keys).not.toContain(unnamed);
    expect(keys).not.toContain(watch);
    const carriedRecord = snap.records.find((r) => r.kind === 'state' && r.key === CARRIED_KEY);
    expect(carriedRecord?.kind === 'state' && carriedIds(carriedRecord.value)).toEqual(new Set([named]));
  });
});

// ─── 21A-19: a watch copy's admission records ────────────────────────────────

describe('21A-19: a watch copy\'s admission record across a content-key switch and compaction', () => {
  const C1 = key('c1');
  const C2 = key('c2');
  const P1 = key('p1');
  const R1 = key('r1');
  const k1 = (): GateKeys => ({ content: ring(C1), principal: ring(P1), request: ring(R1) });
  const k2 = (): GateKeys => ({ content: ring(C2, [C1]), principal: ring(P1), request: ring(R1) });
  /** Burst 2 and one token a minute on a frozen clock: no refill. */
  const limited = { ...GATE_RULEBOOK, admission: { openPlans: 10, pendingHolds: 10, perMinute: 1, burst: 2, deploymentWide: 1_000 } } as Rulebook;
  const declare = (g: Awaited<ReturnType<typeof startGate>>) => g.call(ALICE, 'declare_intent', { goal: 'run it', tools: ['issue_refund'] });
  const approved = (r: Awaited<ReturnType<typeof declare>>): boolean => !r.isError && json(r).status === 'approved';

  it('the record the switch carries is the watch one, plan admission after the switch counts it, compaction keeps it, and the journal verifies and reopens with the balance intact', async () => {
    const h = await home();
    let g = await startGate(h, { keys: k1(), rulebook: limited, mode: 'watch' });
    expect(approved(await declare(g))).toBe(true);
    const oldKey = userAdmissionKeyOf(ring(C1), ALICE.userKey, WATCH_USER_ADMISSION_PREFIX);
    expect((await g.store.get<UserAdmission>(oldKey))!.value).toMatchObject({ rate: { tokens: 1 }, holds: [], aboveCap: [] });
    expect((await g.store.get<UserAdmission>(oldKey))!.value.open).toHaveLength(1);
    // Enforce's keys were never touched.
    expect(await g.store.get(userAdmissionKeyOf(ring(C1), ALICE.userKey))).toBeUndefined();
    expect(await g.store.get('admission/deployment')).toBeUndefined();
    await g.close();

    g = await startGate(h, { keys: k2(), rulebook: limited, mode: 'watch' });
    const carried = (await g.store.get<{ items: Record<string, unknown> }>(CARRIED_KEY))!.value.items;
    expect(Object.keys(carried)).toContain(oldKey);
    // One token was left under the old key: one plan is admitted, not two, and the active record holds the merged balance.
    expect(approved(await declare(g))).toBe(true);
    const newKey = userAdmissionKeyOf(ring(C2, [C1]), ALICE.userKey, WATCH_USER_ADMISSION_PREFIX);
    expect(((await g.store.get<UserAdmission>(newKey))!.value).rate.tokens).toBe(0);
    expect(approved(await declare(g))).toBe(false);

    await compactNow(g.store, h);
    expect((await g.store.get<UserAdmission>(oldKey))!.value.open).toHaveLength(1);
    expect(await g.store.get(newKey)).toBeDefined();
    await g.close();
    expect((await inspectJournal(join(h.dir, JOURNAL_FILE), createFileOps())).damage).toBeNull();

    // Reopened (the compaction moved the clock a day on, so the bucket has refilled): the carried watch record is still
    // listed and still there, the active one too, and enforce's deployment record was never written.
    g = await startGate(h, { keys: k2(), rulebook: limited, mode: 'watch' });
    expect(Object.keys((await g.store.get<{ items: Record<string, unknown> }>(CARRIED_KEY))!.value.items)).toContain(oldKey);
    expect(await g.store.get(oldKey)).toBeDefined();
    expect(await g.store.get(newKey)).toBeDefined();
    expect(await g.store.get('admission/watch/deployment')).toBeDefined();
    expect(await g.store.get('admission/deployment')).toBeUndefined();
    expect(approved(await declare(g))).toBe(true);
    await g.close();
  });
});

describe('compaction: a hold-event subscriber that gets nothing', () => {
  it('its position moves past the events, on two copies and across a restart, so compaction drops them', async () => {
    const h = await home();
    const first = storeOf(h);
    await first.open();
    await fill(first);
    const ring = testRing();
    const got: unknown[] = [];
    const over = (store: FileStateStore) =>
      createHoldEventDelivery(store, [{ name: 'w', scope: { tenant: 'corp/t1', roles: ['legal'] }, deliver: async (d) => (got.push(d), { ackedThroughSeq: 0 }) }], {
        contentKey: () => ring,
        now: () => store.clock.now(),
        tail: { catchUp: () => store.catchUp(), readAfter: (seq, o) => store.readAfter(seq, o), untilOnDisk: (seq) => store.untilOnDisk(seq) },
      });
    const position = async (store: FileStateStore) => ((await store.get('outbox-cursor/w', { fresh: true }))?.value as { seq: number } | undefined)?.seq ?? 0;
    const events = async (store: FileStateStore) => (await store.readAfter(0, { limit: 10_000 })).filter((r) => r.kind === 'event');

    const a = over(first);
    await a.start();
    await a.stop();
    const passed = await position(first);
    const last = (await events(first)).at(-1)!;
    expect(passed).toBe(last.kind === 'event' ? last.seq : 0);

    // A second copy takes delivery over after more events: it goes on from the stored position.
    const second = storeOf(h);
    await second.open();
    const event = { v: 0, seq: 0, eventId: 'evt_9', type: 'hold.created', holdId: 'hold_9', kind: 'call', status: 'pending', approverRole: 'finance', at: T0 };
    expect(await second.commit({ put: { 'outbox/evt_9': event } })).toEqual({ ok: true });
    const b = over(second);
    await b.start();
    await b.stop();
    expect(await position(second)).toBeGreaterThan(passed);
    expect(got).toEqual([]);

    await sinkAcked(second);
    dayLater(h);
    await dutyOf(second, h, undefined, ['w']).tick();
    expect(second.journalMetrics()).toMatchObject({ compactions: 1 });
    expect(await events(second)).toEqual([]);
  });
});
