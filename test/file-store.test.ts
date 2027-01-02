/**
 * The file store for one copy (19-07): the StateStore contract (SS-1 … SS-6)
 * over a journal in a temp directory, and FS-1 … FS-12 and T-M10's startup
 * form. In-process fault injection goes through `FileOps` (D-19-35); the
 * real-process restart and crash forms are `test/multi-copy/restart.multi.ts`.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import { prepareJournalDir } from '../src/journal/dir.js';
import { createFileOps, JournalFailedError } from '../src/journal/fileops.js';
import type { FileOps, RawFs } from '../src/journal/fileops.js';
import {
  createFileStateStore,
  JOURNAL_FILE,
  lowerGenerationRefusal,
  sameGenerationRefusal,
  settingMismatchRefusal,
  SwitchNeededError,
  startupLockRefusal,
} from '../src/journal/file-store.js';
import type { FileStateStore, FileStoreOptions, WriterIdentity } from '../src/journal/file-store.js';
import type { JournalRecord, WriterRecord } from '../src/journal/format.js';
import type { LockName, LockProvider } from '../src/journal/locks.js';
import { openJournalLocks } from '../src/journal/locks.js';
import { inspectJournal } from '../src/journal/recover.js';
import { decisionsFirst, JournalWriter } from '../src/journal/writer.js';
import type { WriterEntry } from '../src/journal/writer.js';
import { prepareRecord } from '../src/journal/chain.js';
import { recover } from '../src/journal/recover.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import { verifyJournal } from '../src/evidence/verify.js';
import { CLOCK_TOLERANCE_MS } from '../src/state/memory-store.js';
import { buildCallerEvidence, evidenceKey, outboxKey, withRecords } from '../src/state/records.js';
import type { HashSetting } from '../src/state/store.js';
import { faultFs } from './support/fault-fs.js';
import { manualClock, runStoreContract, sampleEvidence, sampleEvent } from './support/store-contract.js';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { createMCPackServer } from '../src/build.js';
import { NATIVE_WINDOWS_REFUSAL } from '../src/journal/dir.js';
import { LOCK_SELF_CHECK_REFUSAL } from '../src/journal/locks.js';
import { loadManifest, manifestToolEntry, UNSEALED_RULEBOOK } from '../src/manifest/manifest.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { JOURNAL_NEEDS_KEYS, JOURNAL_NEEDS_MANIFEST, JOURNAL_REQUIRED, PRESENCE_BUSY, startAssembled } from '../src/serve.js';
import { assembleEnforcing } from './support/enforce.js';
import type { Assembled, JournalIo } from '../src/serve.js';
import type { DeploymentKeysConfig } from '../src/keys/provider.js';
import type { RiskEngine } from '../src/engine/risk-engine.js';
import type { JournalConfig, ManifestConfig, MCPackConfig } from '../src/types.js';

// ─── Fixtures ────────────────────────────────────────────────────────────────

/** The contract's sample records are keyed under key ID k1. */
const SETTING: HashSetting = Object.freeze({ alg: 'sha384', contentKeyId: 'k1', principalKeyId: 'k1' });
const POLICY = `sha384:${'b'.repeat(96)}` as const;
const IDENTITY: WriterIdentity = Object.freeze({ generation: 1, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: `sha384:${'e'.repeat(96)}`, mode: 'enforce' });

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

/** A prepared journal directory under the system temp directory (a Linux filesystem, never a Windows drive WSL mounts). */
async function journalDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'mcpack-fs-'));
  dirs.push(root);
  return prepareJournalDir(join(root, 'journal-dir'), { fileOps: createFileOps() });
}

/** An in-process LockProvider: one holder per lock; `busy` makes the write lock look held by another process. */
function memoryLocks(): LockProvider & { busy: Set<LockName>; acquired: number } {
  const held = new Map<LockName, 'shared' | 'exclusive'>();
  const locks = {
    busy: new Set<LockName>(),
    acquired: 0,
    tryExclusive(name: LockName) {
      if (held.has(name)) throw new Error(`already held: ${name}`);
      if (locks.busy.has(name)) return false;
      held.set(name, 'exclusive');
      locks.acquired += 1;
      return true;
    },
    tryShared(name: LockName) {
      if (locks.busy.has(name)) return false;
      held.set(name, 'shared');
      return true;
    },
    release(name: LockName) {
      held.delete(name);
    },
    held: (name: LockName) => held.get(name) ?? null,
    close() {
      held.clear();
    },
  };
  return locks;
}

interface Opened {
  readonly store: FileStateStore;
  readonly dir: string;
  readonly fileOps: FileOps;
  readonly locks: LockProvider;
}

/** A file store over `dir` (default a fresh one), not opened. */
async function fileStore(overrides: Partial<FileStoreOptions> & { readonly raw?: RawFs } = {}): Promise<Opened> {
  const dir = overrides.dir ?? (await journalDir());
  const fileOps = overrides.fileOps ?? createFileOps(overrides.raw);
  const locks = overrides.locks ?? memoryLocks();
  const store = createFileStateStore({ durableWaitTimeoutMs: 30_000, dir, fileOps, locks, setting: SETTING, identity: IDENTITY, policyHash: POLICY, ...overrides });
  cleanups.push(() => store.close());
  return { store, dir, fileOps, locks };
}

async function opened(overrides: Partial<FileStoreOptions> & { readonly raw?: RawFs } = {}): Promise<Opened> {
  const o = await fileStore(overrides);
  await o.store.open();
  return o;
}

/** Every record on disk, in order, through recovery's reader. */
async function recordsOn(dir: string): Promise<JournalRecord[]> {
  const out: JournalRecord[] = [];
  const report = await inspectJournal(join(dir, JOURNAL_FILE), createFileOps(), { onBatch: (b) => void out.push(...b.records) });
  expect(report.damage).toBeNull();
  return out;
}

/** A caller record of `sampleEvidence`'s shape, in another phase. */
function callRecord(decisionId: string, phase: 'authorized' | 'completed') {
  return buildCallerEvidence({
    ts: 1_000_000, phase, decisionId, principalKey: `hmac-sha384:k1:${'a'.repeat(96)}`, role: 'support-agent', tool: 'refund_payment',
    argHash: null, outcome: 'allow', rulesFired: [], planId: null, holdId: null, policyHash: POLICY, facts: null,
  });
}

const seqOf = (r: JournalRecord): number => (r.kind === 'evidence' ? r.record.seq : r.seq);

/** A latch a fault hook can wait on. */
function latch(): { wait: Promise<void>; open(): void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

/**
 * Holds every fsync until `release()`. `entered` resolves once a flush waits in one: that flush took its
 * batches before writing them, so whatever is queued from then on rides the next flush. (A number of
 * ticks is no such point: a flush takes its batches only after catch-up and the write lock, and the
 * lock's worker answers in its own time. On a slow machine a batch queued after the ticks joined the
 * held flush.)
 */
function holdFsyncs(fault: ReturnType<typeof faultFs>): { readonly entered: Promise<void>; release(): void } {
  const gate = latch();
  const entered = latch();
  let holding = true;
  fault.before('fsync', () => {
    if (!holding) return undefined;
    entered.open();
    return gate.wait;
  });
  return {
    entered: entered.wait,
    release: () => {
      holding = false;
      gate.open();
    },
  };
}

const flushTicks = async (n = 20): Promise<void> => {
  for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

// ─── The contract ─────────────────────────────────────────────────────────────

describe('the contract on real locks', () => {
  runStoreContract('file store', async ({ clock }) => {
    const dir = await journalDir();
    const locks = await openJournalLocks(dir);
    const store = createFileStateStore({ durableWaitTimeoutMs: 30_000, dir, fileOps: createFileOps(), locks, clock, setting: SETTING, identity: IDENTITY, policyHash: POLICY });
    cleanups.push(async () => {
      await store.close();
      locks.close();
    });
    return store;
  });
});

// ─── FS-1: versions are seqs ─────────────────────────────────────────────────

describe('FS-1: versions are journal seqs', () => {
  it('FS-1: versions are journal seqs and never repeat across delete, recreate and restart', async () => {
    const { store, dir, locks } = await opened();
    const seen: number[] = [];
    expect(await store.commit({ expect: { a: 0 }, put: { a: 1 } })).toEqual({ ok: true });
    const first = (await store.get<number>('a'))!;
    seen.push(first.version);
    // The version is the seq of the state record that wrote the key.
    const onDisk = (await store.readAfter(0)).filter((r) => r.kind === 'state' && r.key === 'a');
    expect(onDisk.map(seqOf)).toEqual([first.version]);
    expect(await store.commit({ expect: { a: first.version }, put: { a: null } })).toEqual({ ok: true });
    expect(await store.commit({ expect: { a: 0 }, put: { a: 2 } })).toEqual({ ok: true });
    const recreated = (await store.get<number>('a'))!;
    seen.push(recreated.version);
    expect(recreated.version).toBeGreaterThan(first.version);
    await store.close();
    locks.close();

    // Restart: the same version, then a new one that is higher still.
    const again = await opened({ dir });
    const reread = (await again.store.get<number>('a'))!;
    expect(reread).toEqual({ version: recreated.version, value: 2 });
    expect(await again.store.commit({ expect: { a: reread.version }, put: { a: 3 } })).toEqual({ ok: true });
    seen.push((await again.store.get<number>('a'))!.version);
    expect(new Set(seen).size).toBe(seen.length);
    expect([...seen].sort((x, y) => x - y)).toEqual(seen);
  });

  it('a queued write is read back with a provisional version that commits, then lands as its seq', async () => {
    const gate = latch();
    const fault = faultFs();
    const { store } = await opened({ raw: fault.raw });
    fault.before('fsync', () => gate.wait);
    const first = store.commitQueued({ expect: { n: 0 }, put: { n: 1 } });
    expect(await first.queued).toEqual({ ok: true });
    const pending = (await store.get<number>('n'))!;
    expect(pending.value).toBe(1);
    expect(pending.version).toBeLessThan(0);
    // A second batch validated against the queued one.
    const second = store.commitQueued({ expect: { n: pending.version }, put: { n: 2 } });
    expect(await second.queued).toEqual({ ok: true });
    const scanned: [string, unknown][] = [];
    for await (const [key, entry] of store.scan('n')) scanned.push([key, entry.value]);
    expect(scanned).toEqual([['n', 2]]);
    const provisional = (await store.get<number>('n'))!.version;
    gate.open();
    const landed = await first.durable;
    expect(landed.ok && landed.seq).toBeGreaterThan(0);
    const both = await second.durable;
    const now = (await store.get<number>('n'))!;
    expect(now.value).toBe(2);
    expect(both.ok && both.seq).toBe(now.version);
    // The provisional version is an alias of the seq once landed.
    expect(await store.commit({ expect: { n: provisional }, put: { n: 3 } })).toEqual({ ok: true });
  });
});

// ─── FS-2: group commit under load ──────────────────────────────────────────

describe('FS-2: deferral under load', () => {
  it(
    'FS-2: with deferral on, 32 concurrent workers and upstream jitter, seqs are monotonic on disk and both chains verify',
    async () => {
      const { store, dir } = await opened();
      const worker = async (w: number): Promise<void> => {
        for (let i = 0; i < 6; i += 1) {
          const id = `dec_w${w}_${i}`;
          const authorized = callRecord(id, 'authorized');
          for (;;) {
            const cur = await store.get<number>('budget');
            const r = await store.commit(
              withRecords({ expect: { budget: cur?.version ?? 0 }, put: { budget: (cur?.value ?? 0) + 1, [`op/${id}`]: { status: 'reserved' } } }, { evidence: [authorized] }),
            );
            if (r.ok) break;
            expect(r.conflict).toBe('version:budget');
          }
          // Upstream jitter (a fixed pattern, so a run can be repeated), then the deferred completion (durable: false).
          await new Promise((resolve) => setTimeout(resolve, (w * 3 + i) % 4));
          const completed = callRecord(id, 'completed');
          expect(await store.commit(withRecords({ put: { [`op/${id}`]: { status: 'completed' } } }, { evidence: [completed] }), { durable: false })).toEqual({ ok: true });
        }
      };
      await Promise.all(Array.from({ length: 32 }, (_, w) => worker(w)));
      expect((await store.get<number>('budget'))!.value).toBe(32 * 6);
      await store.close();

      const records = await recordsOn(dir);
      const seqs = records.map(seqOf);
      expect(seqs).toEqual(seqs.map((_, i) => i + 1));
      const report = await verifyJournal(join(dir, JOURNAL_FILE));
      expect(report.damage).toBeNull();
      expect(report.tornTail).toBeNull();
      // 1 checkpoint + 32 × 6 × 2 call records.
      expect(report.evidenceSeq).toBe(1 + 32 * 6 * 2);
      // Group commit: far fewer flushes than durable commits.
      expect(store.journalMetrics().flushes).toBeLessThan(32 * 6);
    },
    60_000,
  );
});

// ─── FS-3: decisions first ───────────────────────────────────────────────────

describe('FS-3: decisions first', () => {
  const decision = (id: string, key: string) => withRecords({ put: { [key]: { status: 'approved' } } }, { evidence: [sampleEvidence(id)] });
  const admission = (key: string) => ({ expect: { [key]: 0 }, put: { [key]: { status: 'pending' } } });

  it('FS-3: decisions are written ahead of queued admissions, never ahead of one they read', async () => {
    const fault = faultFs();
    const { store, dir } = await opened({ raw: fault.raw });
    const fsyncs = holdFsyncs(fault);
    // A flush in flight, then admissions and decisions queued behind it.
    const inFlight = store.commit(admission('hold/in-flight'));
    await fsyncs.entered;
    const queued = [
      store.commit(admission('hold/a1')),
      store.commit(admission('hold/a2')),
      store.commit(decision('dec_d1', 'hold/d1')),
      // Shares hold/a2 with an earlier admission: stays after it.
      store.commit(decision('dec_d2', 'hold/a2')),
      store.commit(admission('hold/a3')),
    ];
    fsyncs.release();
    expect(await inFlight).toEqual({ ok: true });
    const results = await Promise.all(queued);
    expect(results.every((r) => r.ok)).toBe(true);
    const order = (await recordsOn(dir))
      .filter((r) => r.kind === 'state' && r.key.startsWith('hold/'))
      .map((r) => (r.kind === 'state' ? `${r.key}:${(r.value as { status: string }).status}` : ''));
    expect(order).toEqual([
      'hold/in-flight:pending',
      'hold/d1:approved',
      'hold/a1:pending',
      'hold/a2:pending',
      'hold/a2:approved',
      'hold/a3:pending',
    ]);
  });

  it('decisionsFirst keeps decisions in order and behind the batches they share keys with', () => {
    const e = (name: string, decides: boolean, keys: string[]) => ({ name, decides, keys: new Set(keys) });
    const out = decisionsFirst([
      e('a1', false, ['x']),
      e('d1', true, ['y']),
      e('a2', false, ['z']),
      e('d2', true, ['z']),
      e('d3', true, ['w']),
      e('a3', false, ['v']),
    ]);
    expect(out.map((x) => x.name)).toEqual(['d1', 'a1', 'a2', 'd2', 'd3', 'a3']);
  });
});

// ─── FS-5: evidence and outbox ───────────────────────────────────────────────

describe('FS-5: evidence and outbox entries are journal records', () => {
  it('FS-5: evidence and outbox puts are journal records, get of an evidence key works, and a second write conflicts', async () => {
    const { store, dir, locks } = await opened();
    const evidence = sampleEvidence('dec_fs5');
    const event = sampleEvent('evt_fs5');
    expect(await store.commit(withRecords({ put: { 'hold/fs5': { status: 'approved' } } }, { evidence: [evidence], events: [event] }))).toEqual({ ok: true });
    const records = await store.readAfter(0);
    const ev = records.find((r) => r.kind === 'evidence' && (r.record as unknown as { decisionId: string }).decisionId === 'dec_fs5');
    const evt = records.find((r) => r.kind === 'event');
    expect(ev).toBeDefined();
    expect(evt).toBeDefined();
    if (evt?.kind !== 'event') throw new Error('no event');
    expect(evt.event.seq).toBe(evt.seq);
    // get returns the record as it was committed, under the seq that wrote it.
    const got = await store.get(evidenceKey(evidence));
    expect(got).toEqual({ version: seqOf(ev!), value: evidence });
    expect(Object.isFrozen(got)).toBe(true);
    expect((await store.get(outboxKey(event)))?.value).toEqual(event);
    expect((await store.get(outboxKey(event)))?.version).toBe(evt.seq);
    // A second write of either conflicts, also while the first is only queued.
    expect(await store.commit(withRecords({ put: {} }, { evidence: [evidence] }))).toEqual({ ok: false, conflict: `version:${evidenceKey(evidence)}` });
    expect(await store.commit(withRecords({ put: {} }, { events: [event] }))).toEqual({ ok: false, conflict: `version:${outboxKey(event)}` });
    const again = sampleEvidence('dec_fs5_b');
    const first = store.commitQueued(withRecords({ put: {} }, { evidence: [again] }));
    expect(await store.get(evidenceKey(again))).toBeUndefined();
    expect(await store.commit(withRecords({ put: {} }, { evidence: [again] }))).toEqual({ ok: false, conflict: `version:${evidenceKey(again)}` });
    expect((await first.durable).ok).toBe(true);
    const scanned: string[] = [];
    for await (const [key] of store.scan('evidence/', { fresh: true })) scanned.push(key);
    expect(scanned).toEqual([evidenceKey(evidence), evidenceKey(again)].sort());
    await store.close();
    locks.close();

    // After a restart: found by key, still refused twice.
    const reopened = await opened({ dir });
    expect((await reopened.store.get(evidenceKey(evidence)))?.value).toEqual(evidence);
    expect((await reopened.store.get(outboxKey(event)))?.value).toEqual(event);
    expect((await reopened.store.commit(withRecords({ put: {} }, { evidence: [evidence] }))).ok).toBe(false);
  });

  it('refuses records the journal would refuse, before anything is queued', async () => {
    const { store } = await opened();
    const evidence = sampleEvidence('dec_bad');
    // Under another key than its own decision and phase.
    expect(await store.commit({ expect: { 'evidence/x': 0 }, put: { 'evidence/x': evidence } })).toEqual({ ok: false, conflict: 'record_invalid' });
    // Not an object; deleted; an unknown phase; a tag under a key the setting doesn't name.
    expect(await store.commit({ put: { [evidenceKey(evidence)]: 'text' } })).toEqual({ ok: false, conflict: 'record_invalid' });
    expect(await store.commit({ put: { [evidenceKey(evidence)]: null } })).toEqual({ ok: false, conflict: 'record_invalid' });
    const unknownPhase = { ...evidence, phase: 'nope' };
    expect(await store.commit({ put: { 'evidence/dec_bad/nope': unknownPhase } })).toEqual({ ok: false, conflict: 'record_invalid' });
    const otherKey = buildCallerEvidence({ ...evidence, principalKey: `hmac-sha384:k9:${'a'.repeat(96)}` });
    expect(await store.commit(withRecords({ put: {} }, { evidence: [otherKey] }))).toEqual({ ok: false, conflict: 'record_invalid' });
    // An event under another key; a lone surrogate (RFC 8785 refuses it).
    expect(await store.commit({ put: { 'outbox/other': sampleEvent('evt_x') } })).toEqual({ ok: false, conflict: 'record_invalid' });
    expect(await store.commit({ put: { s: '\ud800' } })).toEqual({ ok: false, conflict: 'record_invalid' });
    // An empty batch commits at once.
    expect(await store.commit({ put: {} })).toEqual({ ok: true });
    expect((await store.commitQueued({ put: {} }).durable).ok).toBe(true);
  });

  it('readAfter returns durable records after a seq, in order, at most a limit', async () => {
    const { store } = await opened();
    for (let i = 0; i < 5; i += 1) await store.commit({ put: { [`k${i}`]: i } });
    const all = await store.readAfter(0);
    expect(all.map(seqOf)).toEqual(all.map((_, i) => i + 1));
    const after = await store.readAfter(3, { limit: 2 });
    expect(after.map(seqOf)).toEqual([4, 5]);
    expect(await store.readAfter(store.headSeq)).toEqual([]);
  });
});

// ─── FS-6: the gate clock from the journal ───────────────────────────────────

describe('FS-6: the clock', () => {
  it('FS-6: after reopening, the high-water mark equals the highest header time; a clock more than 5 s behind starts in the alarm', async () => {
    const ahead = manualClock(5_000_000);
    const { store, dir, locks } = await opened({ clock: ahead.clock });
    ahead.set(5_000_100);
    await store.commit({ put: { a: 1 } });
    ahead.set(5_000_250);
    await store.commit({ put: { b: 1 } });
    await store.close();
    locks.close();
    const before = await inspectJournal(join(dir, JOURNAL_FILE), createFileOps());
    expect(before.maxTime).toBe(5_000_250);

    // The machine's clock is now 10 s behind the journal.
    const behind = manualClock(5_000_250 - 2 * CLOCK_TOLERANCE_MS);
    await opened({ dir, clock: behind.clock });
    expect(behind.clock.now()).toBe(5_000_250);
    expect(behind.clock.alarm()).toEqual({ stepMs: 2 * CLOCK_TOLERANCE_MS, active: true });
    const after = await inspectJournal(join(dir, JOURNAL_FILE), createFileOps());
    expect(after.maxTime).toBe(behind.clock.now());
  });
});

// ─── Writing: notAfter at append, the failed state, the durable wait ─────────

describe('the writer', () => {
  it('refuses at append a batch whose notAfter the gate time reached, and the queued batches that read it (the cascade)', async () => {
    const fault = faultFs();
    const clock = manualClock(1_000_000);
    const { store } = await opened({ raw: fault.raw, clock: clock.clock });
    const fsyncs = holdFsyncs(fault);
    const blocker = store.commit({ put: { blocker: 1 } });
    await fsyncs.entered;
    const expiring = store.commitQueued({ expect: { plan: 0 }, put: { plan: 1 }, notAfter: 1_000_500 });
    expect(await expiring.queued).toEqual({ ok: true });
    const token = (await store.get('plan'))!.version;
    const dependent = store.commitQueued({ expect: { plan: token }, put: { plan: 2 } });
    const unrelated = store.commitQueued({ put: { other: 1 } });
    expect(await dependent.queued).toEqual({ ok: true });
    // Time passes notAfter before the next flush appends.
    clock.set(1_000_500);
    fsyncs.release();
    await blocker;
    expect(await expiring.durable).toEqual({ ok: false, conflict: 'notAfter' });
    expect(await dependent.durable).toEqual({ ok: false, conflict: 'version:plan' });
    expect((await unrelated.durable).ok).toBe(true);
    expect(await store.get('plan')).toBeUndefined();
    const m = store.journalMetrics();
    expect(m.conflicts.notAfter).toBe(1);
    expect(m.conflicts.version).toBe(1);
  });

  it('enters the failed state on an fsync error: nothing acknowledged, every later commit rejects, the write lock is kept', async () => {
    const fault = faultFs();
    const locks = memoryLocks();
    const { store } = await opened({ raw: fault.raw, locks });
    await store.commit({ put: { ok: 1 } });
    fault.fail('fsync', 'EIO');
    const first = store.commit({ put: { lost: 1 } });
    const durableFalse = store.commit({ put: { later: 1 } }, { durable: false });
    await expect(first).rejects.toBeInstanceOf(JournalFailedError);
    expect(await durableFalse).toEqual({ ok: true });
    await expect(store.commit({ put: { after: 1 } })).rejects.toBeInstanceOf(JournalFailedError);
    expect(await store.get('lost')).toBeUndefined();
    expect(await store.get('later')).toBeUndefined();
    expect(locks.held('write')).toBe('exclusive');
    expect(store.journalMetrics().state).toBe('failed');
  });

  it('a batch whose durable wait times out answers durable_timeout, stays queued, and calls onLate when it lands', async () => {
    const gate = latch();
    const fault = faultFs();
    const { store } = await opened({ raw: fault.raw, durableWaitTimeoutMs: 50 });
    fault.before('fsync', () => gate.wait);
    let landedLate!: () => void;
    const late = new Promise<void>((resolve) => (landedLate = resolve));
    const onLate = vi.fn(() => landedLate());
    const result = await store.commit({ put: { slow: 1 } }, { onLate });
    expect(result).toEqual({ ok: false, conflict: 'durable_timeout' });
    expect(store.journalMetrics().durableTimeouts).toBe(1);
    gate.open();
    await late;
    expect(onLate).toHaveBeenCalledTimes(1);
    expect((await store.get('slow'))?.value).toBe(1);
  });

  it('a batch whose durable wait timed out and that is then never written calls onLost, once, with why, and never onLate; one that fails in time calls neither', async () => {
    const fault = faultFs();
    let t = 1_000;
    const { store } = await opened({ raw: fault.raw, durableWaitTimeoutMs: 50, clock: createGateClock({ wall: () => t }) });
    const fsyncs = holdFsyncs(fault);
    const ends: string[] = [];
    const ending = (name: string) => ({ onLate: () => void ends.push(`${name} landed`), onLost: (conflict: string) => void ends.push(`${name} lost: ${conflict}`) });
    const first = store.commit({ put: { a: 1 } }, ending('first'));
    await fsyncs.entered;
    // Queued behind it: one expires before its turn, one reads it and falls with it, the last is refused at once.
    const second = store.commit({ put: { b: 1 }, notAfter: 2_000 }, ending('second'));
    const third = store.commit({ expect: { b: (await store.get('b'))!.version }, put: { c: 1 } }, ending('third'));
    expect(await store.commit({ expect: { a: 0 }, put: { a: 2 } }, ending('fourth'))).toEqual({ ok: false, conflict: 'version:a' });
    for (const answer of [first, second, third]) expect(await answer).toEqual({ ok: false, conflict: 'durable_timeout' });
    expect(ends).toEqual([]);
    t = 2_000;
    fsyncs.release();
    await store.flush();
    expect(ends).toEqual(['first landed', 'second lost: notAfter', 'third lost: version:b']);
    // A failed disk: nobody knows what is on it.
    const broken = latch();
    fault.before('fsync', () => broken.wait);
    expect(await store.commit({ put: { d: 1 } }, ending('fifth'))).toEqual({ ok: false, conflict: 'durable_timeout' });
    fault.fail('fsync', 'EIO');
    broken.open();
    await vi.waitFor(() => expect(ends.slice(3)).toEqual(['fifth lost: journal_failed']));
  });

  it('a record the journal refuses at sealing fails its batch and the batches that read it; the rest of the flush is written', async () => {
    const fault = faultFs();
    const { store } = await opened({ raw: fault.raw });
    const fsyncs = holdFsyncs(fault);
    const blocker = store.commit({ put: { blocker: 1 } });
    await fsyncs.entered;
    const head = store.headSeq;
    // The carried list's shape is the chain's to check (19-04): a writer-side refusal.
    const bad = store.commitQueued({ put: { 'mcpack/carried': 'not a list' } });
    expect(await bad.queued).toEqual({ ok: true });
    const token = (await store.get('mcpack/carried'))!.version;
    const after = store.commitQueued({ expect: { 'mcpack/carried': token }, put: { 'mcpack/carried': null } });
    const unrelated = store.commitQueued({ put: { unrelated: 1 } });
    fsyncs.release();
    await blocker;
    expect(await bad.durable).toEqual({ ok: false, conflict: 'record_invalid' });
    expect(await after.durable).toEqual({ ok: false, conflict: 'version:mcpack/carried' });
    // The same flush's other batches are written.
    expect((await unrelated.durable).ok).toBe(true);
    expect(store.headSeq).toBe(head + 2);
    expect(await store.get('mcpack/carried')).toBeUndefined();
    expect(await store.commit({ put: { fine: 1 } })).toEqual({ ok: true });
  });

  it('durable: false batches start no flush; the idle timer carries them, and close drains them', async () => {
    const { store, dir } = await opened({ idleFlushMs: 10_000 });
    const head = store.headSeq;
    expect(await store.commit({ put: { late: 1 } }, { durable: false })).toEqual({ ok: true });
    expect(store.headSeq).toBe(head);
    await store.close();
    expect((await recordsOn(dir)).some((r) => r.kind === 'state' && r.key === 'late')).toBe(true);

    let flushed!: () => void;
    const idleFlush = new Promise<void>((resolve) => (flushed = resolve));
    const idle = await opened({ idleFlushMs: 5, flushStamps: () => flushed() });
    const before = idle.store.headSeq;
    await idle.store.commit({ put: { late: 2 } }, { durable: false });
    // Nothing else starts a flush: the idle timer's flush writes it.
    await idleFlush;
    expect(idle.store.headSeq).toBeGreaterThan(before);
  });

  it('a batch past the journal limits is refused whole', async () => {
    const { store } = await opened();
    const fits = 'x'.repeat(PERSISTED_LIMITS.recordBytes - 64);
    const put = Object.fromEntries(Array.from({ length: 260 }, (_, i) => [`big${i}`, fits]));
    expect(await store.commit({ put })).toEqual({ ok: false, conflict: 'batch_too_large' });
    expect(store.journalMetrics().conflicts.batchTooLarge).toBe(1);
  });

  it('waits for the write lock another process holds', async () => {
    const locks = memoryLocks();
    const { store } = await opened({ locks });
    locks.busy.add('write');
    const waiting = store.commit({ put: { w: 1 } });
    await flushTicks();
    expect(await store.get('w')).toBeDefined();
    locks.busy.delete('write');
    expect(await waiting).toEqual({ ok: true });
  });
});

// ─── Opening ──────────────────────────────────────────────────────────────────

describe('opening', () => {
  it('writes the first checkpoint, then a writer record per start with a rising writer number', async () => {
    const { store, dir, locks } = await opened();
    const report = await (async () => {
      await store.close();
      locks.close();
      const again = await fileStore({ dir });
      return again.store.open();
    })();
    expect(report.epoch).toBe(2);
    expect(report.configGeneration).toBe(1);
    expect(report.configFingerprint).toBe(IDENTITY.fingerprint);
    const records = await recordsOn(dir);
    expect(records[0]).toMatchObject({ kind: 'evidence', record: { phase: 'checkpoint', reason: 'first', nextHash: SETTING, policyHash: POLICY } });
    const writers = records.filter((r): r is WriterRecord => r.kind === 'writer');
    expect(writers.map((w) => w.writer)).toEqual([1, 2]);
    expect(writers[0]).toMatchObject({ generation: 1, fingerprint: IDENTITY.fingerprint, manifest: IDENTITY.manifest, mode: 'enforce', node: process.version });
    expect(writers[0]!.mcpack).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('21A-10: the writer record carries the report it is given, and the one a start with no check would give when it is given none', async () => {
    const report = { checked: true, failed: ['ancestor_user', 'launcher'] };
    const given = await opened({ identity: { ...IDENTITY, mode: 'watch', enforcement: report } });
    expect((await recordsOn(given.dir)).find((r): r is WriterRecord => r.kind === 'writer')).toMatchObject({ mode: 'watch', enforcement: report });
    const enforcing = await opened();
    expect((await recordsOn(enforcing.dir)).find((r): r is WriterRecord => r.kind === 'writer')).toMatchObject({ mode: 'enforce', enforcement: { checked: true, failed: [] } });
    const watching = await opened({ identity: { ...IDENTITY, mode: 'watch' } });
    expect((await recordsOn(watching.dir)).find((r): r is WriterRecord => r.kind === 'writer')).toMatchObject({ mode: 'watch', enforcement: { checked: false, failed: [] } });
  });

  it('T-M10: a lower generation, or the same generation with another fingerprint, is refused before it writes anything', async () => {
    const { store, dir, locks } = await opened({ identity: { ...IDENTITY, generation: 7 } });
    await store.close();
    locks.close();
    const size = (await inspectJournal(join(dir, JOURNAL_FILE), createFileOps())).bytes;
    const lower = await fileStore({ dir, identity: { ...IDENTITY, generation: 6 } });
    await expect(lower.store.open()).rejects.toThrow(lowerGenerationRefusal(6, 7));
    const other = await fileStore({ dir, identity: { ...IDENTITY, generation: 7, fingerprint: `sha384:${'1'.repeat(96)}` } });
    await expect(other.store.open()).rejects.toThrow(sameGenerationRefusal(7));
    expect((await inspectJournal(join(dir, JOURNAL_FILE), createFileOps())).bytes).toBe(size);
    // Refused, it serves nothing.
    await expect(other.store.get('x')).rejects.toThrow("journal store isn't open");
    // A higher one starts; then its fingerprint is the one to match.
    const higher = await opened({ dir, identity: { ...IDENTITY, generation: 8, fingerprint: `sha384:${'2'.repeat(96)}` } });
    await higher.store.close();
    const same = await opened({ dir, identity: { ...IDENTITY, generation: 8, fingerprint: `sha384:${'2'.repeat(96)}` } });
    expect(same.store.writerNumber).toBe(3);
  });

  it('a journal written under another hash setting needs a switch (19-15): the shared open refuses with SwitchNeededError and writes nothing', async () => {
    const { store, dir } = await opened();
    await store.close();
    const size = (await inspectJournal(join(dir, JOURNAL_FILE), createFileOps())).bytes;
    const other: HashSetting = { alg: 'sha384', contentKeyId: 'k2', principalKeyId: 'k1' };
    const next = await fileStore({ dir, setting: other });
    const refused = next.store.open();
    await expect(refused).rejects.toBeInstanceOf(SwitchNeededError);
    await expect(refused).rejects.toThrow(settingMismatchRefusal(SETTING, other));
    expect((await inspectJournal(join(dir, JOURNAL_FILE), createFileOps())).bytes).toBe(size);
  });

  it('repairs a torn tail and writes its gap record before serving', async () => {
    const { store, dir } = await opened();
    await store.commit({ put: { a: 1 } });
    await store.close();
    await writeFile(join(dir, JOURNAL_FILE), Buffer.from('MCJ1 torn'), { flag: 'a' });
    const repaired = await fileStore({ dir });
    const report = await repaired.store.open();
    expect(report.tornTailBytes).toBe(9);
    expect(report.quarantineFile).toMatch(/^quarantine\/torn-\d+-\d+\.bin$/);
    const gap = (await recordsOn(dir)).find((r) => r.kind === 'evidence' && r.record.phase === 'gap');
    expect(gap).toMatchObject({ record: { cause: 'torn_tail', discardedBytes: 9, quarantineFile: report.quarantineFile } });
  });

  it("writes a lost gap record: a repair a crash interrupted before its gap (19-04's double fault)", async () => {
    const { store, dir } = await opened();
    await store.close();
    const head = (await inspectJournal(join(dir, JOURNAL_FILE), createFileOps())).headSeq;
    await writeFile(join(dir, 'quarantine', `torn-${head + 1}-1700000000000.bin`), Buffer.alloc(12));
    await writeFile(join(dir, 'quarantine', `torn-${head + 1}-1600000000000.bin`), Buffer.alloc(3));
    await writeFile(join(dir, 'quarantine', `torn-${head + 5}-1800000000000.bin`), Buffer.alloc(3));
    const next = await fileStore({ dir });
    const report = await next.store.open();
    expect(report).toMatchObject({ tornTailBytes: 12, quarantineFile: `quarantine/torn-${head + 1}-1700000000000.bin` });
    await next.store.close();
    // Once written, it isn't written again.
    const third = await fileStore({ dir });
    expect((await third.store.open()).tornTailBytes).toBe(0);
    // No quarantine directory at all is no lost gap.
    const none = await fileStore({ dir, listDir: () => Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' })) });
    await third.store.close();
    expect((await none.store.open()).tornTailBytes).toBe(0);
  });

  it('refuses when the write lock stays busy at startup, and when opened twice', async () => {
    const locks = memoryLocks();
    locks.busy.add('write');
    const busy = await fileStore({ locks, startupLockTimeoutMs: 20, lockRetryMs: 1 });
    await expect(busy.store.open()).rejects.toThrow(startupLockRefusal(20));
    locks.busy.delete('write');
    await busy.store.open();
    await expect(busy.store.open()).rejects.toThrow('already opened');
    await busy.store.close();
    // A clean journal looks for a lost gap; a listing error stops startup.
    const listDir = vi.fn(() => Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' })));
    const broken = await fileStore({ dir: busy.dir, listDir });
    await expect(broken.store.open()).rejects.toThrow('EACCES');
  });

  it('a failed startup write keeps the write lock', async () => {
    const first = await opened();
    await first.store.close();
    const fault = faultFs();
    const locks = memoryLocks();
    const { store } = await fileStore({ dir: first.dir, raw: fault.raw, locks });
    fault.fail('fsync', 'EIO');
    await expect(store.open()).rejects.toBeInstanceOf(JournalFailedError);
    expect(locks.held('write')).toBe('exclusive');
  });

  it('is closed after close, and not open before open', async () => {
    const { store } = await fileStore();
    await expect(store.commit({ put: {} })).rejects.toThrow("isn't open");
    await expect(store.commitQueued({ put: {} }).durable).rejects.toThrow("isn't open");
    await store.close();
    await expect(store.get('x')).rejects.toThrow(/closed/);
    await store.close();
  });
});


describe('the writer alone', () => {
  /** A writer over a journal a store opened, with its own lock provider. */
  async function writerOver(raw?: RawFs): Promise<{ writer: JournalWriter; locks: ReturnType<typeof memoryLocks> }> {
    const { store, dir } = await opened();
    await store.close();
    const fileOps = createFileOps(raw);
    const path = join(dir, JOURNAL_FILE);
    const recovered = await recover(path, fileOps);
    const fd = await fileOps.open(path, 'r+');
    cleanups.push(() => fileOps.close(fd).catch(() => undefined));
    const locks = memoryLocks();
    // Like a copy at recovery, its clock starts at the journal's highest batch time (a wall clock stepped back
    // would stamp a batch below the last one's, which the chain refuses).
    const clock = createGateClock();
    if (recovered.maxTime !== null) clock.observe(recovered.maxTime);
    const writer = new JournalWriter({ fd, fileOps, locks, chain: recovered.chain, writer: 9, offset: recovered.bytes, clock });
    return { writer, locks };
  }

  function entry(keys: string[], value: unknown): WriterEntry & { result: Promise<string> } {
    let settle!: (outcome: string) => void;
    const result = new Promise<string>((resolve) => (settle = resolve));
    return {
      records: [prepareRecord({ kind: 'state', key: keys[0]!, value }, 'sha384')],
      keys: new Set(keys),
      durable: true,
      decides: false,
      notAfter: undefined,
      bytes: 1024,
      done: () => settle('done'),
      fail: (failure) => settle(failure.kind === 'conflict' ? failure.conflict : 'failed'),
      result,
    };
  }

  it('cascade fails the queued batches that share a key, transitively, and leaves the rest', async () => {
    const { writer, locks } = await writerOver();
    locks.busy.add('write');
    const a = entry(['a'], 1);
    const b = entry(['b', 'a'], 2);
    const c = entry(['c', 'b'], 3);
    const d = entry(['d'], 4);
    for (const e of [a, b, c, d]) writer.enqueue(e);
    await flushTicks();
    writer.cascade(new Set(['a']));
    locks.busy.delete('write');
    expect(await Promise.all([a.result, b.result, c.result, d.result])).toEqual(['version:a', 'version:a', 'version:b', 'done']);
    await writer.drain();
  });

  it('writes one journal batch per flush: a queue past the batch limits takes several flushes, in order', async () => {
    const { writer, locks } = await writerOver();
    const before = writer.chain.batches;
    // Upper bounds just under half the payload limit: two fit one batch, the third waits for the next flush.
    const big = (key: string) => ({ ...entry([key], key), bytes: 2 * 1024 * 1024 - 1 });
    const entries = ['b1', 'b2', 'b3'].map(big);
    locks.busy.add('write');
    for (const e of entries) writer.enqueue(e);
    await flushTicks();
    locks.busy.delete('write');
    expect(await Promise.all(entries.map((e) => e.result))).toEqual(['done', 'done', 'done']);
    expect(writer.chain.batches - before).toBe(2);
    await writer.drain();
  });

  it('fails at once once failed', async () => {
    const fault = faultFs();
    const { writer, locks } = await writerOver(fault.raw);
    fault.fail('fsync', 'EIO');
    const first = entry(['x'], 1);
    writer.enqueue(first);
    expect(await first.result).toBe('failed');
    const later = entry(['y'], 1);
    writer.enqueue(later);
    expect(await later.result).toBe('failed');
    expect(writer.failure).not.toBeNull();
    expect(locks.held('write')).toBe('exclusive');
    await writer.drain();
  });
});

// ─── Served deployments (Task 2): startup, the turn, the durable wait ──────────

/** One deployment's tools: a plan-gated payment note and a harmless list (the latency harness's shape). */
function paymentTools(calls: { count: number }): BuildToolDefinition[] {
  return [
    {
      name: 'record_payment',
      description: 'Record a payment note',
      inputSchema: {
        type: 'object',
        properties: { amount: { type: 'integer', minimum: 0 }, currency: { type: 'string', maxLength: 8 }, note: { type: 'string', maxLength: 64 } },
        required: ['amount', 'currency'],
      },
      handler: () => {
        calls.count += 1;
        return 'recorded';
      },
    },
    { name: 'list_payments', description: 'List payments', inputSchema: { type: 'object' }, handler: () => 'payments' },
  ] as BuildToolDefinition[];
}

const PAY_RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    list_payments: { needsPlan: false },
    record_payment: {
      needsPlan: true,
      effect: 'record payment note',
      measure: { arg: '/amount', unit: 'cents' },
      target: { arg: '/currency', canonicalise: ['trim', 'casefold'], pattern: '^[a-z]{3}$' },
      sideEffects: 'once',
    },
  },
  planApproverRole: 'approver',
  planCaps: { '*': { tools: { record_payment: { calls: 1_000_000, measure: 1_000_000_000 } }, maxExpiresInSeconds: 86_400 } },
  rollingCaps: [{ id: 'pay.hourly', tools: ['record_payment'], windowSeconds: 3600, calls: 1_000_000 }],
} as Rulebook;

const PAY_ROLES = { agent: { tools: '*' as const }, approver: { tools: '*' as const } };

function deploymentKeys(): DeploymentKeysConfig {
  const k = (id: string) => ({ active: { id, key: randomBytes(32) } });
  return { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k('p1') };
}

interface Deployment {
  readonly root: string;
  readonly journalDir: string;
  readonly calls: { count: number };
  readonly keys: DeploymentKeysConfig;
  manifest(generation: number, extra?: Record<string, unknown>): ManifestConfig;
  start(over?: { generation?: number; config?: Partial<MCPackConfig>; journal?: Partial<JournalConfig>; io?: JournalIo }): Promise<Assembled>;
}

/** A served build-mode deployment over a journal in its own temp directory; restartable with the same keys. */
async function deployment(): Promise<Deployment> {
  const root = await mkdtemp(join(tmpdir(), 'mcpack-served-'));
  dirs.push(root);
  const calls = { count: 0 };
  const keys = deploymentKeys();
  let n = 0;
  const d: Deployment = {
    root,
    journalDir: join(root, 'journal'),
    calls,
    keys,
    manifest(generation, extra = {}) {
      n += 1;
      const file = join(root, `manifest-${n}.json`);
      const doc = {
        mcpackManifest: 1,
        deployment: { id: 'fs-test', generation },
        evidence: { profile: 'facts' },
        hooks: {},
        rulebook: PAY_RULEBOOK,
        tools: paymentTools(calls).map((tool) => manifestToolEntry(tool, 'local')),
        ...extra,
      };
      writeFileSync(file, JSON.stringify(doc));
      return { file, hash: loadManifest(file).hash };
    },
    async start(over = {}) {
      const config: MCPackConfig = {
        roles: PAY_ROLES,
        defaultRole: 'agent',
        keys,
        manifest: d.manifest(over.generation ?? 1),
        journal: { dir: d.journalDir, fsyncProbe: 'off', ...over.journal },
        ...over.config,
      };
      const assembled = assembleEnforcing(config, {
        ...createBuildBackend(paymentTools(calls)),
        serverInfo: { name: 'fs-test', version: '1.0.0' },
        journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked', ...over.io },
      });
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


const textOf = (result: { content?: unknown }): string =>
  ((result.content as { type: string; text?: string }[] | undefined) ?? []).map((c) => c.text ?? '').join('');

const signal = (): AbortSignal => new AbortController().signal;

/** Declare a plan for `record_payment` as the stdio principal; its handle. */
async function declarePlan(started: Assembled, calls = 100): Promise<string> {
  const declared = await started.gate.callTool(
    started.stdioPrincipal,
    'declare_intent',
    { goal: 'record payment notes', tools: ['record_payment'], limits: { record_payment: { max_calls: calls, max_measure: 1_000_000_000 } }, targets: { record_payment: ['usd'] }, expires_in_seconds: 3600 },
    signal(),
  );
  const plan = JSON.parse(textOf(declared)) as { status?: string; plan_handle?: string };
  expect(plan.status).toBe('approved');
  return plan.plan_handle!;
}

const pay = (started: Assembled, handle: string, i = 0) =>
  started.gate.callTool(started.stdioPrincipal, 'record_payment', { amount: 1, currency: 'usd', note: `n${i}`, plan_handle: handle }, signal());

describe('startup with a journal', () => {
  it('FS-7: enforce mode with a rulebook, or with a risk engine, and no journal.dir is refused with the §11.1 text', async () => {
    const d = await deployment();
    const tools = paymentTools(d.calls);
    await expect(
      createMCPackServer({ name: 'x', version: '1', tools, roles: PAY_ROLES, keys: d.keys, manifest: d.manifest(1) } as never),
    ).rejects.toThrow(JOURNAL_REQUIRED);
    const engine: RiskEngine = {
      name: 'allow',
      version: '1',
      evaluateCall: (ctx) => ({ outcome: 'allow', decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'allow', version: '1' }, scores: {}, rulesFired: [] }),
    };
    await expect(
      createMCPackServer({ name: 'x', version: '1', tools, allowAll: true, riskEngine: engine, keys: d.keys, manifest: d.manifest(1, { rulebook: null, hooks: { riskEngine: '1' } }) } as never),
    ).rejects.toThrow(JOURNAL_REQUIRED);
    expect(JOURNAL_REQUIRED).toBe(
      'MCPack: config.journal.dir is required when a rulebook or a risk engine is configured, in watch and enforce mode: quotas, holds and evidence are kept on disk.',
    );
  });

  it('SL-1 (public entry point): an inline rulebook with a journal is the unsealed refusal; a journal needs a manifest and keys', async () => {
    const d = await deployment();
    const tools = paymentTools(d.calls);
    const base = { name: 'x', version: '1', tools, roles: PAY_ROLES, keys: d.keys, journal: { dir: d.journalDir } };
    await expect(createMCPackServer({ ...base, rulebook: PAY_RULEBOOK } as never)).rejects.toThrow(UNSEALED_RULEBOOK);
    await expect(createMCPackServer({ name: 'x', version: '1', tools, allowAll: true, keys: d.keys, journal: { dir: d.journalDir } } as never)).rejects.toThrow(
      JOURNAL_NEEDS_MANIFEST,
    );
    await expect(
      createMCPackServer({ name: 'x', version: '1', tools, allowAll: true, manifest: d.manifest(1, { rulebook: null }), journal: { dir: d.journalDir } } as never),
    ).rejects.toThrow(JOURNAL_NEEDS_KEYS);
  });

  it.each([
    ['not an object', 'here', 'MCPack: config.journal must be an object { dir, durableWaitTimeoutMs?, fsyncBudgetCeilingMs?, fsyncProbe? }, but it is the string "here".'],
    ['an unknown key', { dir: '/var/lib/x', dri: 1 }, 'MCPack: config.journal has the unknown key "dri"'],
    ['a relative dir', { dir: 'var/lib/x' }, 'MCPack: config.journal.dir must be an absolute path, but it is "var/lib/x".'],
    ['no dir', {}, 'MCPack: config.journal.dir must be an absolute path, but it is undefined.'],
    ['a short wait', { dir: '/var/lib/x', durableWaitTimeoutMs: 99 }, 'durableWaitTimeoutMs must be a whole number of milliseconds from 100 to 60000, but it is number 99.'],
    ['a fractional wait', { dir: '/var/lib/x', durableWaitTimeoutMs: 150.5 }, 'durableWaitTimeoutMs must be a whole number'],
    ['a ceiling of 0', { dir: '/var/lib/x', fsyncBudgetCeilingMs: 0 }, 'fsyncBudgetCeilingMs must be a number of milliseconds from 1 to 10000, but it is number 0.'],
    ['an unknown probe', { dir: '/var/lib/x', fsyncProbe: 'always' }, "fsyncProbe must be 'startup' or 'off', but it is the string \"always\"."],
  ])('config.journal: %s is refused', async (_label, journal, message) => {
    await expect(createMCPackServer({ name: 'x', version: '1', tools: paymentTools({ count: 0 }), allowAll: true, journal } as never)).rejects.toThrow(message);
  });

  it('FS-9: native Windows (stubbed platform) is refused with the §11.1 text', async () => {
    const d = await deployment();
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const tools = paymentTools(d.calls);
      // With a journal, and gated without one: both point to WSL.
      await expect(
        createMCPackServer({ name: 'x', version: '1', tools, roles: PAY_ROLES, keys: d.keys, manifest: d.manifest(1), journal: { dir: d.journalDir } } as never),
      ).rejects.toThrow(NATIVE_WINDOWS_REFUSAL);
      await expect(createMCPackServer({ name: 'x', version: '1', tools, roles: PAY_ROLES, keys: d.keys, manifest: d.manifest(1) } as never)).rejects.toThrow(
        NATIVE_WINDOWS_REFUSAL,
      );
    } finally {
      Object.defineProperty(process, 'platform', original);
    }
    expect(NATIVE_WINDOWS_REFUSAL).toBe("MCPack: the durable journal isn't available on native Windows in 2.0. Run the server inside WSL; see docs/journal.md.");
  });

  it('FS-8: a role-only deployment starts without a journal and logs once', async () => {
    vi.resetModules();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fresh = (await import('../src/build.js')) as typeof import('../src/build.js');
    const { NO_JOURNAL_NOTICE } = (await import('../src/serve.js')) as typeof import('../src/serve.js');
    const tools = paymentTools({ count: 0 });
    const a = await fresh.createMCPackServer({ name: 'a', version: '1', tools, roles: { agent: '*' }, defaultRole: 'agent' } as never);
    const b = await fresh.createMCPackServer({ name: 'b', version: '1', tools, allowAll: true } as never);
    cleanups.push(() => a.handle.destroy(), () => b.handle.destroy());
    const notices = warn.mock.calls.filter(([line]) => line === NO_JOURNAL_NOTICE);
    expect(notices).toHaveLength(1);
    expect(NO_JOURNAL_NOTICE).toBe('MCPack: no journal configured: decisions are not recorded.');
    expect(a.handle.metrics().journal).toBeNull();
  });

  it('FS-11: the writer record carries generation, fingerprint, manifest hash and mode', async () => {
    const d = await deployment();
    const started = await d.start({ generation: 4 });
    const writer = (await recordsOn(d.journalDir)).find((r): r is WriterRecord => r.kind === 'writer')!;
    expect(writer).toMatchObject({
      generation: 4,
      fingerprint: started.fingerprint,
      manifest: started.manifest!.hash,
      mode: 'enforce',
      writer: started.journal!.store()!.writerNumber,
    });
    expect(started.handle.metrics().copy).toMatchObject({ writer: writer.writer, generation: 4 });
  });

  it('T-M10 (startup form): a lower generation, or the same with another fingerprint, is refused before it serves any read or write', async () => {
    const d = await deployment();
    const first = await d.start({ generation: 7 });
    first.handle.destroy();
    await first.journal!.close();
    const size = (await inspectJournal(join(d.journalDir, JOURNAL_FILE), createFileOps())).bytes;
    await expect(d.start({ generation: 6 })).rejects.toThrow(lowerGenerationRefusal(6, 7));
    // Another role mapping is another fingerprint.
    await expect(d.start({ generation: 7, config: { roles: { ...PAY_ROLES, auditor: { tools: ['list_payments'] } } } })).rejects.toThrow(sameGenerationRefusal(7));
    expect((await inspectJournal(join(d.journalDir, JOURNAL_FILE), createFileOps())).bytes).toBe(size);
    // A refused copy released everything: the same configuration starts again in this process.
    const again = await d.start({ generation: 7 });
    expect(again.journal!.store()!.writerNumber).toBe(2);
  });

  it('startup refuses when the presence lock stays exclusive, or the lock self-check fails, and cleans up', async () => {
    const d = await deployment();
    const locks = memoryLocks();
    locks.busy.add('presence');
    await expect(d.start({ io: { locks, presenceWaitMs: 30 } })).rejects.toThrow(PRESENCE_BUSY);
    await expect(d.start({ io: { probe: async () => 'acquired' } })).rejects.toThrow(LOCK_SELF_CHECK_REFUSAL);
    const ok = await d.start({ journal: { fsyncProbe: 'startup', fsyncBudgetCeilingMs: 10_000 } });
    const probe = ok.handle.metrics().journal!.fsyncProbe!;
    expect(probe.samples).toBeGreaterThan(0);
    expect(probe.ceilingMs).toBe(10_000);
    expect(probe.overCeiling).toBe(false);
  });
});

describe('the turn and the durable wait', () => {
  it(
    "FS-10: one person's 32 concurrent plan-gated calls share flushes: fewer than 32 fsyncs and no quota.contention",
    async () => {
      const d = await deployment();
      const fault = faultFs();
      const started = await d.start({ io: { raw: fault.raw } });
      const handle = await declarePlan(started);
      const store = started.journal!.store()!;
      const reserved = async (): Promise<number> => {
        let n = 0;
        for await (const [, entry] of store.scan('plan/')) n += (entry.value as { used: Record<string, { calls: number }> }).used['record_payment']?.calls ?? 0;
        return n;
      };
      // The disk holds every fsync until all 32 reservations are queued, so they share the flushes that follow
      // on any machine. (A 3 ms fsync left that to the machine: on a CPU slow enough that the calls reach the
      // journal more than a flush apart, each gets its own.)
      const before = fault.calls.fsync;
      const fsyncs = holdFsyncs(fault);
      const running = Promise.all(Array.from({ length: 32 }, (_, i) => pay(started, handle, i)));
      while ((await reserved()) < 32) await new Promise((resolve) => setImmediate(resolve));
      fsyncs.release();
      const results = await running;
      const used = fault.calls.fsync - before;
      expect(results.map((r) => r.isError === true)).toEqual(Array(32).fill(false));
      expect(d.calls.count).toBe(32);
      expect(used).toBeLessThan(32);
      const m = started.handle.metrics();
      expect(m.decisions).toMatchObject({ allowed: 32, denied: 0, refusedD9: 0 });
      // No call lost a compare-and-set past every attempt.
      const denied = (await recordsOn(d.journalDir)).filter((r) => r.kind === 'evidence' && r.record.phase === 'denied');
      expect(denied).toEqual([]);
    },
    60_000,
  );

  it('FS-4: a stalled fsync past the timeout gives the generic refusal with no dispatch; when the batch lands, its reservation is charged as uncertain', async () => {
    const d = await deployment();
    const fault = faultFs();
    // The plan first, under the default durable wait (a slow disk could make its commit miss 100 ms); then the
    // same journal with the 100 ms wait, so only the stalled commit can miss it.
    const setup = await d.start();
    const handle = await declarePlan(setup);
    setup.handle.destroy();
    await setup.journal!.close();
    // A copy with another durable wait is another configuration (21A-03): generation 2.
    const started = await d.start({ generation: 2, journal: { durableWaitTimeoutMs: 100 }, io: { raw: fault.raw } });
    const stall = latch();
    let stalled = true;
    fault.before('fsync', () => (stalled ? stall.wait : undefined));
    const result = await pay(started, handle);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^Refused\. \(decision dec_[A-Za-z0-9_-]+\)$/);
    expect(d.calls.count).toBe(0);
    const m = started.handle.metrics();
    expect(m.decisions.refusedD9).toBe(1);
    expect(m.journal!.durableTimeouts).toBeGreaterThanOrEqual(1);
    // The batch lands after all: what it reserved stays charged, as uncertain.
    stalled = false;
    stall.open();
    const store = started.journal!.store()!;
    await vi.waitFor(async () => {
      const ops: { status: string }[] = [];
      for await (const [, entry] of store.scan('op/')) ops.push(entry.value as { status: string });
      expect(ops.map((op) => op.status)).toEqual(['uncertain']);
    });
    const plans: { used: Record<string, { calls: number }> }[] = [];
    for await (const [, entry] of store.scan('plan/')) plans.push(entry.value as never);
    expect(plans.some((plan) => plan.used['record_payment']?.calls === 1)).toBe(true);
    // The uncertain status shows as soon as its batch is queued, before it is on disk: close drains every
    // queued batch (durable: false ones too), then the journal file holds the records.
    started.handle.destroy();
    await started.journal!.close();
    const phases = (await recordsOn(d.journalDir)).filter((r) => r.kind === 'evidence').map((r) => (r.kind === 'evidence' ? r.record.phase : ''));
    expect(phases).toEqual(expect.arrayContaining(['authorized', 'denied', 'uncertain']));
    expect(d.calls.count).toBe(0);
  });

  it('a failed journal refuses gated calls (D9) and counts them', async () => {
    const d = await deployment();
    const fault = faultFs();
    const started = await d.start({ io: { raw: fault.raw } });
    const handle = await declarePlan(started);
    fault.fail('fsync', 'EIO');
    const result = await pay(started, handle);
    expect(textOf(result)).toMatch(/^Refused\./);
    expect(d.calls.count).toBe(0);
    const m = started.handle.metrics();
    expect(m.decisions.refusedD9).toBe(1);
    expect(m.journal!.state).toBe('failed');
    // A tool without a plan is refused too: its authorized record can't be written.
    const list = await started.gate.callTool(started.stdioPrincipal, 'list_payments', {}, signal());
    expect(textOf(list)).toMatch(/^Refused\./);
  });

  it('a batch that fails at the flush reruns stages 6 to 9 (the cascade), and the call goes through', async () => {
    // The gate's clock reads Date.now when the deployment starts: faking Date alone gives it a clock the
    // test moves, while timers, the disk and the lock's worker keep real time.
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    const d = await deployment();
    const fault = faultFs();
    const started = await d.start({ io: { raw: fault.raw } });
    const handle = await declarePlan(started);
    const store = started.journal!.store()!;
    // Hold the flush, queue a batch on the plan that will expire at append, then the call behind it.
    const fsyncs = holdFsyncs(fault);
    const blocker = store.commit({ put: { 'test/blocker': 1 } });
    await fsyncs.entered;
    let planKey = '';
    for await (const [key] of store.scan('plan/')) planKey = key;
    const plan = (await store.get(planKey))!;
    // The gate's time stands still until the test moves it: accepted when queued, whatever the machine.
    const notAfter = started.gate.now() + 1;
    const doomed = store.commitQueued({ expect: { [planKey]: plan.version }, put: { [planKey]: plan.value }, notAfter });
    expect(await doomed.queued).toEqual({ ok: true });
    const doomedVersion = (await store.get(planKey))!.version;
    const call = pay(started, handle);
    // The call's reservation is queued behind the doomed batch (it read its write) once the plan shows it.
    while ((await store.get(planKey))!.version === doomedVersion) await new Promise((resolve) => setImmediate(resolve));
    // The gate's time reaches notAfter before the next flush stamps its batches: the append refuses it.
    vi.setSystemTime(notAfter);
    fsyncs.release();
    await blocker;
    expect(await doomed.durable).toEqual({ ok: false, conflict: 'notAfter' });
    const result = await call;
    expect(result.isError).not.toBe(true);
    expect(d.calls.count).toBe(1);
  });
});

// ─── Reconcile and assembly edges (19-07 coverage follow-up) ─────────────────

describe('reconcile and assembly edges', () => {
  it('a retry of an uncertain retryable operation whose claim misses the durable wait is a D9 refusal, with no dispatch', async () => {
    const d = await deployment();
    const fault = faultFs();
    const retryable = {
      ...PAY_RULEBOOK,
      tools: { ...PAY_RULEBOOK.tools, record_payment: { ...PAY_RULEBOOK.tools['record_payment']!, sideEffects: 'retryable' } },
    } as Rulebook;
    // The plan is declared first, under the default durable wait: on a slow disk (a loaded CI runner) its commit
    // could otherwise miss this test's 100 ms wait and the plan be refused. Then the same journal reopens with the
    // 100 ms wait and the fault hook, so only the commits this test stalls on purpose can miss it.
    const setup = await d.start({ config: { manifest: d.manifest(1, { rulebook: retryable }) } });
    const handle = await declarePlan(setup);
    setup.handle.destroy();
    await setup.journal!.close();
    // Another durable wait is another configuration (21A-03): generation 2.
    const started = await d.start({ journal: { durableWaitTimeoutMs: 100 }, io: { raw: fault.raw }, config: { manifest: d.manifest(2, { rulebook: retryable }) } });
    const store = started.journal!.store()!;
    const retry = () =>
      started.gate.callTool(started.stdioPrincipal, 'record_payment', { amount: 1, currency: 'usd', note: 'retry', plan_handle: handle }, signal(), {
        operationId: 'op-retry-1',
      });
    const statuses = async (): Promise<string[]> => {
      const out: string[] = [];
      for await (const [, entry] of store.scan('op/')) out.push((entry.value as { status: string }).status);
      return out;
    };
    let stall: Promise<void> | undefined;
    fault.before('fsync', () => stall);

    // The first attempt's reservation misses the durable wait, then lands: the operation is uncertain.
    const first = latch();
    stall = first.wait;
    expect(textOf(await retry())).toMatch(/^Refused\./);
    stall = undefined;
    first.open();
    await vi.waitFor(async () => expect(await statuses()).toEqual(['uncertain']));

    // The retry reconciles it: a retryable tool claims it to run again, and that claim misses the durable wait.
    const second = latch();
    stall = second.wait;
    const result = await retry();
    expect(textOf(result)).toMatch(/^Refused\. \(decision dec_[A-Za-z0-9_-]+\)$/);
    expect(d.calls.count).toBe(0);
    expect(started.handle.metrics().decisions.refusedD9).toBe(2);
    stall = undefined;
    second.open();
    await vi.waitFor(async () => {
      const denied = (await store.readAfter(0)).filter((r) => r.kind === 'evidence' && r.record.phase === 'denied');
      expect(denied.map((r) => (r.kind === 'evidence' ? (r.record as unknown as { rulesFired: string[] }).rulesFired : []))).toEqual([
        ['journal.durable_timeout'],
        ['journal.durable_timeout'],
      ]);
    });
    expect(d.calls.count).toBe(0);
  });

  it("an injected store beside config.journal is refused; before startAssembled opens the journal, the gate's store refuses", async () => {
    const d = await deployment();
    const config: MCPackConfig = { roles: PAY_ROLES, defaultRole: 'agent', keys: d.keys, manifest: d.manifest(1), journal: { dir: d.journalDir, fsyncProbe: 'off' } };
    const input = {
      ...createBuildBackend(paymentTools(d.calls)),
      serverInfo: { name: 'fs-test', version: '1.0.0' },
      journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' as const },
    };
    expect(() => assembleEnforcing(config, { ...input, store: createMemoryStateStore() })).toThrow(
      'MCPack: internal: an injected store and config.journal exclude each other.',
    );
    const assembled = assembleEnforcing(config, input);
    cleanups.push(() => assembled.handle.destroy());
    // The store throws ("the journal isn't open yet"); the call fails closed, undispatched.
    const early = await assembled.gate.callTool(assembled.stdioPrincipal, 'list_payments', {}, signal());
    expect(early.isError).toBe(true);
    expect(textOf(early)).toMatch(/^Refused\. \(decision dec_[A-Za-z0-9_-]+\)$/);
    expect(d.calls.count).toBe(0);
  });
});
