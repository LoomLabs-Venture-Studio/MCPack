/**
 * Single duties across copies, in process (plan 19-12; ADR-001 §4.7 item 8;
 * D-19-21 … D-19-23; 19-FORMAT-DRAFT §1, §6.4, §8). Copies are stores and
 * served assemblies on one journal directory with an in-process lock table
 * and injected heartbeat files and clocks (D-19-35); the real-process forms
 * are in `test/multi-copy/` (T-M6, DU-4, DU-6, DU-7, T-M2, T-M10, FL-3).
 *
 * - DU-1: one holder per duty; the epoch rises on every acquisition or takeover.
 * - DU-2: a resumed holder that sees a newer epoch stops and releases.
 * - DU-3: delivery reads only entries after its position (no `outbox/` scan), across a restart.
 * - DU-5: only the sweep duty's copy sweeps; the others' timers do nothing.
 * - The drain as a duty, the listener as a duty, `mcpack-approve --journal`,
 *   reads that carry authority, and the checkpoint fence.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import type { Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { runApproveCli, journalSocketFor } from '../src/approver/cli.js';
import {
  journalApproverSocketPath,
  journalSocketPath,
  probeApproverSocket,
  startApproverListener,
  startApproverListenerDuty,
} from '../src/approver/listener.js';
import type { ApproverDutyHost, ListenerEnvironment } from '../src/approver/listener.js';
import type { ApprovalQueue } from '../src/approvals/queue.js';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { EvidenceBuffer } from '../src/evidence/buffer.js';
import { createEvidenceDrain, SINK_POSITION_KEY } from '../src/evidence/drain.js';
import type { DrainStore } from '../src/evidence/drain.js';
import { CHECKPOINTS_FILE, createFileEvidenceSink } from '../src/evidence/file-sink.js';
import type { FileSinkIo } from '../src/evidence/file-sink.js';
import { readFileSinkRecords } from '../src/evidence/file-sink-reader.js';
import type { Checkpoint, CheckpointStore, EvidenceSink } from '../src/evidence/sink.js';
import { CURSOR_PREFIX, createHoldEventDelivery, outboxRetention } from '../src/events/delivery.js';
import type { HoldEventSubscriber } from '../src/events/delivery.js';
import { prepareJournalDir } from '../src/journal/dir.js';
import { COMPACTION_KEY, createCompactionDuty, readCompactionRecord } from '../src/journal/compaction.js';
import {
  createDuties,
  DUTY_KEY_PREFIX,
  DUTY_NAMES,
  dutyFenceLine,
  dutyHeartbeatLine,
  dutyKey,
  dutyLockName,
  dutyLostLine,
  dutyTakeoverLine,
  heartbeatFile,
  nodeHeartbeatIo,
  readDutyRecord,
  refusedOnFence,
} from '../src/journal/duties.js';
import type { DutiesOptions, DutyHandle, DutyName, DutyStore, DutyWork, HeartbeatIo } from '../src/journal/duties.js';
import { createFileStateStore } from '../src/journal/file-store.js';
import type { FileStateStore } from '../src/journal/file-store.js';
import { createFileOps, nodeRawFs } from '../src/journal/fileops.js';
import type { RawFs } from '../src/journal/fileops.js';
import type { JournalRecord } from '../src/journal/format.js';
import type { LockMode, LockName, LockProvider } from '../src/journal/locks.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import { holdKeyOf } from '../src/plans/plan-store.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { createSweepDuty, fencedCheckpoints, ONE_APPROVER_LISTENER, servingSurface, startAssembled, SUPERSEDED_READ } from '../src/serve.js';
import type { Assembled, EvidenceIo, JournalIo } from '../src/serve.js';
import { buildHoldEvent, withRecords } from '../src/state/records.js';
import type { CommitBatch, EvidenceRecord, HashSetting, StateStore, Versioned } from '../src/state/store.js';
import type { DeploymentKeysConfig } from '../src/keys/provider.js';
import type { EvidenceConfig, JournalConfig, MCPackConfig } from '../src/types.js';
import { testRing } from './support/counting-upstream.js';
import { assembleEnforcing } from './support/enforce.js';
import { separateApprover, separateApproverMapping, stdioWithApproverApi } from './support/separate-approver.js';

// ─── Fixtures ────────────────────────────────────────────────────────────────

const SETTING: HashSetting = Object.freeze({ alg: 'sha384', contentKeyId: 'k1', principalKeyId: 'k1' });
const POLICY = `sha384:${'b'.repeat(96)}` as const;
const IDENTITY = { generation: 1, fingerprint: `sha384:${'1'.repeat(96)}`, manifest: `sha384:${'e'.repeat(96)}`, mode: 'enforce' } as const;

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function tempRoot(prefix = 'mcpack-du-'): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(root);
  return root;
}

const ticks = async (n = 5): Promise<void> => {
  for (let i = 0; i < n; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

/** OS locks between in-process copies: an exclusive lock excludes every other holder. */
function lockTable(): { provider(): LockProvider & { failing: boolean } } {
  const holders = new Map<LockName, Map<LockProvider, LockMode>>();
  const on = (name: LockName): Map<LockProvider, LockMode> => {
    let map = holders.get(name);
    if (map === undefined) holders.set(name, (map = new Map()));
    return map;
  };
  return {
    provider() {
      const p: LockProvider & { failing: boolean } = {
        failing: false,
        tryExclusive(name) {
          if (p.failing) throw new Error('lock file unusable');
          const map = on(name);
          if (map.has(p)) throw new Error(`already held: ${name}`);
          if (map.size > 0) return false;
          map.set(p, 'exclusive');
          return true;
        },
        tryShared(name) {
          const map = on(name);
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

/** A shared in-memory duty store: versions rise per commit; `catchUp` can be made to fail. */
function memoryDutyStore(): DutyStore & { failing: boolean; commits: CommitBatch[]; readonly map: Map<string, Versioned<unknown>> } {
  const map = new Map<string, Versioned<unknown>>();
  let version = 0;
  const store = {
    failing: false,
    commits: [] as CommitBatch[],
    map,
    async get<T>(key: string) {
      return map.get(key) as Versioned<T> | undefined;
    },
    async commit(batch: CommitBatch) {
      store.commits.push(batch);
      for (const [key, v] of Object.entries(batch.expect ?? {})) {
        if ((map.get(key)?.version ?? 0) !== v) return { ok: false as const, conflict: `version:${key}` };
      }
      version += 1;
      for (const [key, value] of Object.entries(batch.put)) {
        if (value === null) map.delete(key);
        else map.set(key, { version, value });
      }
      return { ok: true as const };
    },
    async catchUp() {
      if (store.failing) throw new Error('journal failed');
    },
  };
  return store;
}

/** Heartbeat files in memory, on an injected wall clock. */
function memoryHeartbeat(): HeartbeatIo & { readonly times: Map<string, number>; failTouch: boolean; failRead: boolean; mtimeMsSync(path: string): number | null } {
  const times = new Map<string, number>();
  const hb = {
    times,
    failTouch: false,
    failRead: false,
    async touch(path: string, wallMs: number) {
      if (hb.failTouch) throw new Error('EIO');
      times.set(path, wallMs);
    },
    async mtimeMs(path: string) {
      if (hb.failRead) throw new Error('EACCES');
      return times.get(path) ?? null;
    },
    mtimeMsSync(path: string) {
      if (hb.failRead) throw new Error('EACCES');
      return times.get(path) ?? null;
    },
  };
  return hb;
}

/** A duty's work that records what happened to it. */
function recorder(): DutyWork & { readonly events: string[] } {
  const events: string[] = [];
  return {
    events,
    start: (duty) => void events.push(`start ${duty.epoch}`),
    stop: (reason) => void events.push(`stop ${reason}`),
  };
}

interface DutyWorld {
  readonly store: ReturnType<typeof memoryDutyStore>;
  readonly hb: ReturnType<typeof memoryHeartbeat>;
  readonly table: ReturnType<typeof lockTable>;
  /** The wall clock; setting it moves the steady clock by as much (time passing). */
  wall: number;
  /** The steady clock (`monoNow`). */
  readonly mono: number;
  /** A wall-clock step: the wall clock alone moves (an NTP or VM step, the board's WSL2 drift). */
  stepWall(deltaMs: number): void;
  copy(writer: number, extra?: Partial<DutiesOptions>): ReturnType<typeof createDuties> & { readonly locks: ReturnType<ReturnType<typeof lockTable>['provider']>; readonly logs: string[] };
}

function dutyWorld(): DutyWorld {
  let wall = 1_000_000;
  let mono = 50_000;
  const world: DutyWorld = {
    store: memoryDutyStore(),
    hb: memoryHeartbeat(),
    table: lockTable(),
    get wall() {
      return wall;
    },
    set wall(at: number) {
      mono += at - wall;
      wall = at;
    },
    get mono() {
      return mono;
    },
    stepWall(deltaMs) {
      wall += deltaMs;
    },
    copy(writer, extra = {}) {
      const locks = world.table.provider();
      const logs: string[] = [];
      const duties = createDuties({
        journalDir: '/j',
        locks,
        store: world.store,
        writer: () => writer,
        gateNow: () => world.wall,
        heartbeat: world.hb,
        wallNow: () => world.wall,
        monoNow: () => world.mono,
        timers: false,
        log: (line) => void logs.push(line),
        ...extra,
      });
      cleanups.push(() => duties.stop());
      return Object.assign(duties, { locks, logs });
    },
  };
  return world;
}

// ─── The duty framework ──────────────────────────────────────────────────────

describe('duties: locks, heartbeats, epochs (ADR-001 §4.7 item 8)', () => {
  // 20-RV-10 (review finding #5 (c)): a second concurrent stop() or resign() shares the first call's promise.
  it.each(['stop', 'resign'] as const)('%s() called twice at once: the second resolves only when the work has stopped', async (method) => {
    const w = dutyWorld();
    const a = w.copy(1);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    a.register('drain', { start: () => undefined, stop: () => gate });
    await a.start();
    const first = a[method]();
    const second = a[method]();
    let secondDone = false;
    void second.then(() => void (secondDone = true));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(secondDone).toBe(false);
    release();
    await Promise.all([first, second]);
    expect(secondDone).toBe(true);
  });

  it('DU-1: one holder per duty; the epoch rises on every acquisition or takeover', async () => {
    const w = dutyWorld();
    const a = w.copy(1);
    const b = w.copy(2);
    const c = w.copy(3);
    const [wa, wb, wc] = [recorder(), recorder(), recorder()];
    const ha = a.register('drain', wa);
    const hb = b.register('drain', wb);
    const hc = c.register('drain', wc);
    await a.start();
    await b.start();
    await c.start();
    // One holder: A, at epoch 1, with the lock; the others stand by.
    expect([a.held('drain'), b.held('drain'), c.held('drain')]).toEqual([true, false, false]);
    expect(ha.epoch).toBe(1);
    expect(ha.lockHeld).toBe(true);
    expect(readDutyRecord((await w.store.get(dutyKey('drain')))?.value)).toEqual({ v: 0, epoch: 1, writer: 1, at: w.wall });
    expect(ha.fence()).toEqual({ [dutyKey('drain')]: w.store.map.get(dutyKey('drain'))!.version });
    expect(hb.fence()).toBeNull();
    expect(wa.events).toEqual(['start 1']);
    // A stops cleanly: its heartbeat goes back to 0, its lock frees; B acquires at its next try, epoch 2.
    await a.stop();
    expect(wa.events).toEqual(['start 1', 'stop stopped']);
    expect(w.hb.times.get(heartbeatFile('/j', 'drain'))).toBe(0);
    await b.tick();
    expect([b.held('drain'), c.held('drain')]).toEqual([true, false]);
    expect(hb.epoch).toBe(2);
    // B's heartbeat goes quiet past the liveness timeout while it keeps the lock: C, which saw it still at its
    // last try (F-1: a standby takes over only a heartbeat that stayed still), takes over, epoch 3.
    await b.beat();
    await c.tick();
    expect(hc.held).toBe(false);
    w.wall += 15_001;
    await c.tick();
    expect(hc.held).toBe(true);
    expect(hc.epoch).toBe(3);
    expect(hc.takeovers).toBe(1);
    expect(hc.lockHeld).toBe(false);
    expect(c.metrics().drain).toEqual({ held: true, epoch: 3, takeovers: 1, fenceRefusals: 0 });
    expect(DUTY_NAMES.filter((name) => c.metrics()[name].held)).toEqual(['drain']);
    // B comes back: its retry reads epoch 3, it stops and releases; C takes the lock at its next heartbeat.
    await b.tick();
    expect(hb.held).toBe(false);
    expect(wb.events).toEqual(['start 2', 'stop lost']);
    await c.beat();
    expect(hc.lockHeld).toBe(true);
    // Within the liveness timeout nobody takes over.
    const d = w.copy(4);
    const hd = d.register('drain', recorder());
    await d.start();
    expect(hd.held).toBe(false);
    expect(hd.epoch).toBe(3);
  });

  it('DU-2: a resumed holder that sees a newer epoch stops and releases; its fenced commits are refused, and the new holder gets the lock at a heartbeat', async () => {
    const w = dutyWorld();
    const a = w.copy(1);
    const b = w.copy(2);
    const wa = recorder();
    const ha = a.register('events', wa);
    const hb = b.register('events', recorder());
    await a.start();
    await b.start();
    const fence = ha.fence()!;
    // A is paused: its heartbeat ages; B takes over without the lock.
    w.wall += 20_000;
    await b.tick();
    expect(hb.held).toBe(true);
    expect(hb.lockHeld).toBe(false);
    // A resumes. A commit it makes under its old fence is refused.
    const late = await w.store.commit({ expect: { ...fence }, put: { 'outbox-cursor/x': { v: 1, seq: 9 } } });
    expect(late.ok).toBe(false);
    // Its next retry catches up, reads epoch 2, stops its work and releases the lock.
    await a.tick();
    expect(ha.held).toBe(false);
    expect(wa.events).toEqual(['start 1', 'stop lost']);
    expect(a.locks.held(dutyLockName('events'))).toBeNull();
    // The heartbeat stays the new holder's (a lost duty doesn't reset it).
    expect(w.hb.times.get(heartbeatFile('/j', 'events'))).toBe(w.wall);
    // B takes the freed lock at its next retry (or heartbeat).
    await b.tick();
    expect(hb.lockHeld).toBe(true);
    // A tries again later, finds the lock busy and B's heartbeat fresh: it stays on standby.
    await a.tick();
    expect(ha.held).toBe(false);
  });

  /**
   * A copy whose catch-up waits until `release()`: the step between taking a duty's lock and claiming it. Before
   * F-1's residual fix the first heartbeat came after it, so holding it held the heartbeat back. A test pushes the
   * release onto `cleanups` after its copies, so it runs before they stop (a stop waits for the claim).
   */
  const slowClaim = (w: DutyWorld): { readonly store: DutyStore; release(): void } => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    return { store: { ...w.store, catchUp: async () => (await gate, w.store.catchUp()) }, release: () => release() };
  };

  for (const before of ['missing', 'set back to 0 by a clean stop', 'left by a copy that died long ago'] as const) {
    it(`F-1: two copies starting at once: the one that took the lock isn't taken over, though its claim takes past two heartbeats (the file ${before}); one claim, epoch 1`, async () => {
      const w = dutyWorld();
      const file = heartbeatFile('/j', 'listener');
      if (before === 'set back to 0 by a clean stop') w.hb.times.set(file, 0);
      if (before === 'left by a copy that died long ago') w.hb.times.set(file, w.wall - 3_600_000);
      const slow = slowClaim(w);
      const a = w.copy(1, { store: slow.store });
      const wa = recorder();
      const ha = a.register('listener', wa);
      // A takes the lock and its catch-up waits (a write lock held elsewhere, a busy machine).
      const lockedAt = w.wall;
      const starting = a.start();
      await ticks();
      expect(a.locks.held(dutyLockName('listener'))).toBe('exclusive');
      expect(ha.held).toBe(false);
      // B starts beside it and looks at every retry, more than two heartbeats apart, while A's claim still waits and A beats.
      const b = w.copy(2);
      cleanups.push(() => slow.release());
      const hb = b.register('listener', recorder());
      await b.start();
      for (let i = 0; i < 4; i += 1) {
        w.wall += 5_000;
        await a.beat();
        await b.tick();
        expect(hb.held).toBe(false);
        expect(hb.takeovers).toBe(0);
      }
      // A wrote its heartbeat the moment it took the lock, and at each beat while it claimed.
      expect(w.hb.times.get(file)).toBeGreaterThan(lockedAt);
      // A's claim goes through: one claim, epoch 1.
      slow.release();
      await starting;
      expect(ha.held).toBe(true);
      expect(ha.epoch).toBe(1);
      expect(wa.events).toEqual(['start 1']);
      w.wall += 5_000;
      await a.beat();
      await b.tick();
      expect(hb.held).toBe(false);
      expect(hb.takeovers).toBe(0);
      expect(readDutyRecord(w.store.map.get(dutyKey('listener'))?.value)?.epoch).toBe(1);
      expect(w.store.commits.filter((c) => Object.hasOwn(c.put, dutyKey('listener')))).toHaveLength(1);
    });
  }

  it('F-1: a holder whose work takes long to start (its slot busy) keeps beating; the standby beside it never takes over', async () => {
    const w = dutyWorld();
    let started!: () => void;
    const starting = new Promise<void>((resolve) => (started = resolve));
    const a = w.copy(1);
    const ha = a.register('drain', { start: () => starting, stop: () => undefined });
    void a.start();
    await ticks();
    expect(ha.held).toBe(true);
    const b = w.copy(2);
    cleanups.push(() => started());
    const hb = b.register('drain', recorder());
    await b.start();
    // 20 s of B's tries while A's work is still starting: A's beats don't wait for it.
    for (let i = 0; i < 4; i += 1) {
      w.wall += 5_000;
      await a.beat();
      await b.tick();
      expect(hb.held).toBe(false);
    }
    expect(hb.takeovers).toBe(0);
    started();
  });

  it('F-1: a holder stopped right after taking the lock (its claim never finishes, no beats) is still taken over within the liveness timeout plus one retry', async () => {
    const w = dutyWorld();
    const stuck = slowClaim(w);
    const a = w.copy(1, { store: stuck.store });
    a.register('drain', recorder());
    void a.start();
    await ticks();
    const lockedAt = w.wall;
    const b = w.copy(2);
    cleanups.push(() => stuck.release());
    const hb = b.register('drain', recorder());
    await b.start();
    expect(hb.held).toBe(false);
    // A is stopped: no beats. B tries every 5 s; the first try past the liveness timeout takes over.
    let took = 0;
    for (let i = 1; i <= 5 && !hb.held; i += 1) {
      w.wall += 5_000;
      await b.tick();
      if (hb.held) took = w.wall - lockedAt;
    }
    expect(hb.held).toBe(true);
    expect(hb.takeovers).toBe(1);
    expect(took).toBeLessThanOrEqual(15_000 + 5_000);
    stuck.release();
  });

  /**
   * A lock provider whose next `busyTries` tries of `name` answer busy while nobody holds it: SQLite's answer to two
   * copies trying at once, or to a try while another copy creates the lock file's table (F-1's residual, 19-12).
   */
  const contended = (w: DutyWorld, name: LockName): { readonly locks: LockProvider; busyTries: number } => {
    const real = w.table.provider();
    const out = {
      busyTries: 0,
      locks: {
        ...real,
        tryExclusive: (lock: LockName): boolean => {
          if (lock === name && out.busyTries > 0) {
            out.busyTries -= 1;
            return false;
          }
          return real.tryExclusive(lock);
        },
      },
    };
    return out;
  };

  it('F-1: a lock that reads busy while nobody holds it, with no heartbeat written yet, isn\'t taken over; the next free try claims it the normal way', async () => {
    const w = dutyWorld();
    const c = contended(w, dutyLockName('sweep'));
    const b = w.copy(2, { locks: c.locks });
    const hb = b.register('sweep', recorder());
    // Two looks 5 s apart, the lock busy at both (another copy trying at once, or creating the file): no heartbeat, the same record.
    c.busyTries = 1;
    await b.start();
    w.wall += 5_000;
    c.busyTries = 1;
    await b.tick();
    expect(hb.held).toBe(false);
    expect(hb.takeovers).toBe(0);
    expect(w.store.commits).toHaveLength(0);
    // The lock is free at the next try: an acquisition, not a takeover.
    w.wall += 5_000;
    await b.tick();
    expect(hb.held).toBe(true);
    expect(hb.epoch).toBe(1);
    expect(hb.takeovers).toBe(0);
  });

  it('F-1: a stale heartbeat and a lock that reads busy at the look but is free at the try just after: claimed through the lock, not taken over', async () => {
    const w = dutyWorld();
    w.hb.times.set(heartbeatFile('/j', 'compaction'), w.wall - 3_600_000);
    const c = contended(w, dutyLockName('compaction'));
    const b = w.copy(2, { locks: c.locks });
    const wb = recorder();
    const hb = b.register('compaction', wb);
    c.busyTries = 1;
    await b.start();
    // I-6: B has read the heartbeat still for the liveness timeout of its own steady clock.
    w.wall += 15_000;
    c.busyTries = 1;
    await b.tick();
    expect(hb.held).toBe(true);
    expect(hb.epoch).toBe(1);
    expect(hb.takeovers).toBe(0);
    expect(b.locks.held(dutyLockName('compaction'))).toBe(null);
    expect(c.locks.held(dutyLockName('compaction'))).toBe('exclusive');
    expect(w.hb.times.get(heartbeatFile('/j', 'compaction'))).toBe(w.wall);
    expect(wb.events).toEqual(['start 1']);
  });

  it('F-1: a lock still busy at the try just after the look, because a copy took it meanwhile: its heartbeat has moved, no takeover', async () => {
    const w = dutyWorld();
    const file = heartbeatFile('/j', 'compaction');
    w.hb.times.set(file, w.wall - 3_600_000);
    const a = w.copy(1);
    const ha = a.register('compaction', recorder());
    let starting: Promise<void> | undefined;
    let arm = false;
    // B's heartbeat read at its second look returns the old time; A takes the lock right after it (its heartbeat in the same step).
    const heartbeat: HeartbeatIo = {
      touch: (path, ms) => w.hb.touch(path, ms),
      mtimeMs: async (path) => {
        const at = await w.hb.mtimeMs(path);
        if (arm) {
          arm = false;
          starting = a.start();
        }
        return at;
      },
    };
    const c = contended(w, dutyLockName('compaction'));
    const b = w.copy(2, { locks: c.locks, heartbeat });
    const hb = b.register('compaction', recorder());
    c.busyTries = 1;
    await b.start();
    // I-6: B has read the heartbeat still for the liveness timeout, so it reaches the try just after the look.
    w.wall += 15_000;
    c.busyTries = 1;
    arm = true;
    await b.tick();
    await starting;
    expect(hb.held).toBe(false);
    expect(hb.takeovers).toBe(0);
    expect(ha.held).toBe(true);
    expect(ha.epoch).toBe(1);
    expect(w.store.commits.filter((commit) => Object.hasOwn(commit.put, dutyKey('compaction')))).toHaveLength(1);
  });

  it('F-1: a holder whose heartbeat can\'t be written isn\'t taken over; its duty moves when its lock frees', async () => {
    const w = dutyWorld();
    const broken = memoryHeartbeat();
    broken.failTouch = true;
    const a = w.copy(1, { heartbeat: broken });
    const ha = a.register('events', recorder());
    await a.start();
    expect(ha.held).toBe(true);
    const b = w.copy(2);
    const hb = b.register('events', recorder());
    await b.start();
    for (let i = 0; i < 6; i += 1) {
      w.wall += 5_000;
      await a.beat();
      await b.tick();
      expect(hb.held).toBe(false);
    }
    await a.stop();
    w.wall += 5_000;
    await b.tick();
    expect(hb.held).toBe(true);
    expect(hb.epoch).toBe(2);
    expect(hb.takeovers).toBe(0);
  });

  it('F-1: a standby that keeps looking takes a paused holder over within the liveness timeout plus one retry; a heartbeat that moves resets the look', async () => {
    const w = dutyWorld();
    const a = w.copy(1);
    a.register('events', recorder());
    await a.start();
    const b = w.copy(2);
    const hb = b.register('events', recorder());
    await b.start();
    // A is alive: its heartbeat moves between B's tries, so B's view never stays the same.
    for (let i = 0; i < 4; i += 1) {
      w.wall += 5_000;
      await a.beat();
      await b.tick();
      expect(hb.held).toBe(false);
    }
    // A stops (paused) right after a beat. B keeps trying every 5 s: the first try past 15 s takes over.
    const pausedAt = w.wall;
    let took = 0;
    for (let i = 1; i <= 5 && !hb.held; i += 1) {
      w.wall += 5_000;
      await b.tick();
      if (hb.held) took = w.wall - pausedAt;
    }
    expect(hb.held).toBe(true);
    expect(took).toBeLessThanOrEqual(15_000 + 5_000);
  });

  it('two copies taking over at once: the epoch record is read before the heartbeat, so only one compare-and-set wins', async () => {
    const w = dutyWorld();
    const holder = w.copy(1);
    holder.register('sweep', recorder());
    await holder.start();
    const b = w.copy(2);
    const c = w.copy(3);
    const hb = b.register('sweep', recorder());
    const hc = c.register('sweep', recorder());
    // Both have looked before (F-1), then the holder's heartbeat goes stale.
    await Promise.all([b.tick(), c.tick()]);
    w.wall += 16_000;
    await Promise.all([b.tick(), c.tick()]);
    expect([hb.held, hc.held].filter(Boolean)).toHaveLength(1);
    expect(Math.max(hb.epoch, hc.epoch)).toBe(2);
  });

  it('a failed journal gives a duty up and takes none; an unusable lock file and a heartbeat that can\'t be written are logged once; a failed start is logged', async () => {
    const w = dutyWorld();
    const a = w.copy(1);
    const wa = recorder();
    a.register('compaction', wa);
    await a.start();
    expect(a.held('compaction')).toBe(true);
    // The journal fails: the holder's next retry gives the duty up.
    w.store.failing = true;
    await a.tick();
    expect(a.held('compaction')).toBe(false);
    expect(wa.events.at(-1)).toBe('stop lost');
    // And takes none while it stays failed: the lock is free, but the catch-up throws.
    await a.tick();
    expect(a.held('compaction')).toBe(false);
    expect(a.locks.held(dutyLockName('compaction'))).toBeNull();
    // A takeover needs a readable journal too.
    const b = w.copy(2);
    const other = w.table.provider();
    expect(other.tryExclusive(dutyLockName('compaction'))).toBe(true);
    b.register('compaction', recorder());
    w.wall += 20_000;
    await b.start();
    expect(b.held('compaction')).toBe(false);
    w.store.failing = false;
    // An unreadable heartbeat: no takeover.
    w.hb.failRead = true;
    await b.tick();
    expect(b.held('compaction')).toBe(false);
    w.hb.failRead = false;
    // The first readable look (A's last beat, still) is remembered, not acted on (F-1).
    await b.tick();
    expect(b.held('compaction')).toBe(false);
    w.wall += 15_000;
    // Still for the liveness timeout: but B can't write the heartbeat, so it doesn't take over (I-8); logged once.
    w.hb.failTouch = true;
    await b.tick();
    await b.tick();
    expect(b.held('compaction')).toBe(false);
    expect(b.logs.filter((l) => l.includes("compaction duty's heartbeat file can't be written"))).toHaveLength(1);
    // Nothing latched: once it can write it, the next try takes over.
    w.hb.failTouch = false;
    await b.tick();
    expect(b.held('compaction')).toBe(true);
    // A beat whose write fails is logged with the rest (once per duty), and changes nothing.
    w.hb.failTouch = true;
    await b.beat();
    expect(b.held('compaction')).toBe(true);
    w.hb.failTouch = false;
    // An unusable lock file: logged once, treated as busy.
    const c = w.copy(3);
    c.locks.failing = true;
    c.register('listener', recorder());
    await c.start();
    await c.tick();
    expect(c.logs.filter((l) => l.includes("listener duty's lock can't be used"))).toHaveLength(1);
    // A work whose start throws: logged; the duty is held all the same.
    const d = w.copy(4);
    d.register('drain', { start: () => Promise.reject(new Error('boom')), stop: () => Promise.reject(new Error('boom again')) });
    await d.start();
    expect(d.held('drain')).toBe(true);
    expect(d.logs).toContain("MCPack: the drain duty couldn't start: boom");
    // A beat whose work check throws is ignored; a stop whose work throws still releases.
    d.register('events', { start: () => undefined, stop: () => undefined, beat: () => Promise.reject(new Error('beat')) });
    await d.tick();
    await d.beat();
    await d.stop();
    expect(d.held('drain')).toBe(false);
    expect(d.locks.held(dutyLockName('drain'))).toBeNull();
  });

  it('without a log option, duties log to stderr', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const w = dutyWorld();
    const locks = w.table.provider();
    locks.failing = true;
    const duties = createDuties({ journalDir: '/j', locks, store: w.store, writer: () => 1, gateNow: () => 1, heartbeat: w.hb, timers: false });
    cleanups.push(() => duties.stop());
    duties.register('drain', recorder());
    await duties.start();
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("the drain duty's lock can't be used"));
  });

  it('register, unregister, resign and stop: once per name; unregistered duties are released; a resigned copy takes nothing again', async () => {
    const w = dutyWorld();
    const a = w.copy(1);
    const wl = recorder();
    a.register('listener', wl);
    expect(() => a.register('listener', recorder())).toThrow('already registered');
    await a.start();
    await a.start();
    expect(a.held('listener')).toBe(true);
    // A duty registered after start is tried at once.
    a.register('sweep', recorder());
    await vi.waitFor(() => expect(a.held('sweep')).toBe(true));
    await a.unregister('listener');
    await a.unregister('listener');
    expect(wl.events).toEqual(['start 1', 'stop stopped']);
    expect(a.locks.held(dutyLockName('listener'))).toBeNull();
    // Resigning stops every duty and takes none again.
    const ws = recorder();
    a.register('listener', ws);
    await vi.waitFor(() => expect(a.held('listener')).toBe(true));
    await a.resign();
    await a.resign();
    expect(ws.events.at(-1)).toBe('stop resigned');
    expect(DUTY_NAMES.some((name) => a.held(name))).toBe(false);
    await a.tick();
    await a.beat();
    expect(a.held('sweep')).toBe(false);
    a.register('drain', recorder());
    expect(a.held('drain')).toBe(false);
    await a.stop();
    await a.stop();
    // A copy stopped before it started never starts.
    const b = w.copy(2);
    await b.stop();
    await b.start();
    expect(b.metrics().drain).toEqual({ held: false, epoch: 0, takeovers: 0, fenceRefusals: 0 });
  });

  it('a claim that ends after the copy stopped hands the duty straight back', async () => {
    const w = dutyWorld();
    const a = w.copy(1);
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    const commit = w.store.commit.bind(w.store);
    w.store.commit = async (batch) => {
      await slow;
      return commit(batch);
    };
    const work = recorder();
    a.register('sweep', work);
    const starting = a.start();
    await ticks();
    const stopping = a.stop();
    release();
    await starting;
    await stopping;
    expect(a.held('sweep')).toBe(false);
    expect(work.events).toEqual([]);
    // A commit that lands but then reads another epoch back counts as lost.
    const b = w.copy(2);
    w.store.commit = async (batch) => {
      const done = await commit(batch);
      w.store.map.set(dutyKey('drain'), { version: 999, value: { v: 0, epoch: 77, writer: 9, at: 0 } });
      return done;
    };
    b.register('drain', recorder());
    await b.start();
    expect(b.held('drain')).toBe(false);
  });

  it('readDutyRecord accepts epoch records only; the timers run beats and retries', async () => {
    expect(readDutyRecord(undefined)).toBeUndefined();
    expect(readDutyRecord({ v: 1, epoch: 1 })).toBeUndefined();
    expect(readDutyRecord({ v: 0, epoch: 0 })).toBeUndefined();
    expect(readDutyRecord({ v: 0, epoch: 2, writer: 1, at: 3 })).toEqual({ v: 0, epoch: 2, writer: 1, at: 3 });
    expect(DUTY_KEY_PREFIX).toBe('mcpack/duty/');
    const w = dutyWorld();
    const a = w.copy(1, { timers: true, heartbeatMs: 10, retryMs: 20 });
    const beats: number[] = [];
    a.register('drain', { start: () => undefined, stop: () => undefined, beat: () => void beats.push(1) });
    await a.start();
    await vi.waitFor(() => expect(beats.length).toBeGreaterThan(2));
    const catchUp = vi.spyOn(w.store, 'catchUp');
    await vi.waitFor(() => expect(catchUp).toHaveBeenCalled());
    await a.stop();
  });

  it('nodeHeartbeatIo creates the file (0600), sets its time, reads it; null when missing; other errors pass through', async () => {
    const root = await tempRoot();
    const file = join(root, 'drain.hb');
    expect(await nodeHeartbeatIo.mtimeMs(file)).toBeNull();
    // Synchronous (F-1's residual): written when it returns.
    expect(nodeHeartbeatIo.touch(file, 1_700_000_000_000)).toBeUndefined();
    expect(await nodeHeartbeatIo.mtimeMs(file)).toBe(1_700_000_000_000);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    nodeHeartbeatIo.touch(file, 0);
    expect(await nodeHeartbeatIo.mtimeMs(file)).toBe(0);
    expect(() => nodeHeartbeatIo.touch(join(root, 'missing-dir', 'x.hb'), 1)).toThrow();
    writeFileSync(join(root, 'f'), '');
    await expect(nodeHeartbeatIo.mtimeMs(join(root, 'f', 'x'))).rejects.toThrow();
    expect(() => nodeHeartbeatIo.touch(join(root, 'f', 'x'), 1)).toThrow('ENOTDIR');
    // I-4: read at once too; whole ms, so a time that comes back a microsecond off reads as written; and what this process wrote.
    expect(nodeHeartbeatIo.mtimeMsSync!(join(root, 'none.hb'))).toBeNull();
    expect(() => nodeHeartbeatIo.mtimeMsSync!(join(root, 'f', 'x'))).toThrow('ENOTDIR');
    expect(nodeHeartbeatIo.wrote!(join(root, 'none.hb'))).toBeUndefined();
    for (const at of [1_796_200_431_222, 1_796_713_642_702, 1_796_801_256_567]) {
      nodeHeartbeatIo.touch(file, at);
      expect([await nodeHeartbeatIo.mtimeMs(file), nodeHeartbeatIo.mtimeMsSync!(file), nodeHeartbeatIo.wrote!(file)]).toEqual([at, at, at]);
    }
  });
});

// ─── Handing duties over (19-FIX-duties: I-3, I-4, I-6, I-8, N-1, C4) ─────────

describe('handing duties over (19-FIX-duties)', () => {
  type Copy = ReturnType<DutyWorld['copy']>;

  /** One second passes: `beat` copies beat in order (a standby's beat reads the heartbeat), and on every 5 s of the steady clock `tick` copies retry. */
  const second = async (w: DutyWorld, beat: readonly Copy[], tick: readonly Copy[] = []): Promise<void> => {
    w.wall += 1_000;
    for (const copy of beat) await copy.beat();
    if (w.mono % 5_000 === 0) for (const copy of tick) await copy.tick();
  };

  /** A store whose catch-up waits until `release()`. */
  const gatedCatchUp = (w: DutyWorld): { readonly store: DutyStore; release(): void } => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    return { store: { ...w.store, catchUp: async () => (await gate, w.store.catchUp()) }, release: () => release() };
  };

  /** A holder A and a standby B on `name`, three seconds into A beating and B looking. */
  const pair = async (w: DutyWorld, name: DutyName = 'drain', extra: { readonly a?: Partial<DutiesOptions> } = {}) => {
    const a = w.copy(1, extra.a);
    const wa = recorder();
    const ha = a.register(name, wa);
    await a.start();
    const b = w.copy(2);
    const wb = recorder();
    const hb = b.register(name, wb);
    await b.start();
    for (let i = 0; i < 3; i += 1) await second(w, [a, b], [b]);
    return { a, wa, ha, b, wb, hb };
  };

  /** Seconds pass with only `standby` beating and trying, until it holds `handle`'s duty (at most `limit`); the steady ms it took. */
  const untilHeld = async (w: DutyWorld, standby: Copy, handle: { readonly held: boolean }, limit = 30, each?: (second: number) => void): Promise<number> => {
    const t0 = w.mono;
    for (let i = 1; i <= limit && !handle.held; i += 1) {
      each?.(i);
      await second(w, [standby], [standby]);
    }
    return handle.held ? w.mono - t0 : Number.POSITIVE_INFINITY;
  };

  it('I-3: heartbeats run from the start: a duty whose work starts slowly holds back no beat, its own or those of the duties already taken; the standby beside it takes none over', async () => {
    const w = dutyWorld();
    const touched: string[] = [];
    const heartbeat: HeartbeatIo = { touch: (path, ms) => (touched.push(path), w.hb.touch(path, ms)), mtimeMs: (path) => w.hb.mtimeMs(path) };
    let started!: () => void;
    const slow = new Promise<void>((resolve) => (started = resolve));
    const a = w.copy(1, { heartbeat, timers: true, heartbeatMs: 5, retryMs: 600_000 });
    const ha = a.register('drain', recorder());
    const he = a.register('events', { start: () => slow, stop: () => undefined });
    cleanups.push(() => started());
    const starting = a.start();
    await vi.waitFor(() => expect([ha.held, he.held]).toEqual([true, true]));
    const b = w.copy(2);
    const hb = [b.register('drain', recorder()), b.register('events', recorder())];
    await b.start();
    // 20 s of B's tries while A's first round still waits on the events work: A beats throughout.
    for (let i = 0; i < 4; i += 1) {
      w.wall += 5_000;
      const before = touched.length;
      await vi.waitFor(() => expect(touched.length).toBeGreaterThan(before + 4));
      await b.tick();
      expect(hb.map((h) => h.held)).toEqual([false, false]);
    }
    started();
    await starting;
  });

  it('I-3: a copy resigned while its first round runs leaves no timer behind', async () => {
    const w = dutyWorld();
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const cleared = vi.spyOn(globalThis, 'clearInterval');
    const gate = gatedCatchUp(w);
    const a = w.copy(1, { store: gate.store, timers: true, heartbeatMs: 4_321, retryMs: 8_765 });
    a.register('sweep', recorder());
    const starting = a.start();
    await ticks();
    const resigning = a.resign();
    gate.release();
    await starting;
    await resigning;
    const ours = intervals.mock.calls.flatMap((call, i) => ([4_321, 8_765].includes(call[1] as number) ? [intervals.mock.results[i]!.value as unknown] : []));
    const gone = new Set(cleared.mock.calls.map((call) => call[0] as unknown));
    expect(ours.filter((timer) => !gone.has(timer))).toEqual([]);
  });

  it('I-4: a paused holder is taken over; when it dies, a third copy starting at once leaves the duty to the live takeover holder', async () => {
    const w = dutyWorld();
    const { a, b, hb } = await pair(w);
    expect(await untilHeld(w, b, hb)).toBeLessThanOrEqual(17_000);
    expect(hb.lockHeld).toBe(false);
    // A is killed: its lock frees. C starts before B's next beat and takes the freed lock.
    a.locks.close();
    const c = w.copy(3);
    const wc = recorder();
    const hc = c.register('drain', wc);
    await c.start();
    expect(c.locks.held(dutyLockName('drain'))).toBe('exclusive');
    expect(hc.held).toBe(false);
    // B beats: C sees the heartbeat move and leaves the lock; B takes it at its next beat.
    await second(w, [b, c]);
    expect(c.locks.held(dutyLockName('drain'))).toBeNull();
    await second(w, [b, c]);
    expect(hb.lockHeld).toBe(true);
    // Nothing changes hands after: C stands by.
    for (let i = 0; i < 20; i += 1) await second(w, [b, c], [b, c]);
    expect([hb.held, hb.lockHeld, hc.held]).toEqual([true, true, false]);
    expect(wc.events).toEqual([]);
    expect(hb.epoch).toBe(2);
    expect(w.store.commits.filter((commit) => Object.hasOwn(commit.put, dutyKey('drain')))).toHaveLength(2);
  });

  it('I-4: a resumed holder gives the duty up and frees its lock; a standby that has watched the takeover holder beat takes the lock but leaves the duty to it', async () => {
    const w = dutyWorld();
    const { a, b, hb } = await pair(w);
    expect(await untilHeld(w, b, hb)).toBeLessThanOrEqual(17_000);
    // C started meanwhile and has seen B beat.
    const c = w.copy(3);
    const hc = c.register('drain', recorder());
    await c.start();
    await second(w, [b, c]);
    // A resumes: its retry reads the newer epoch, stops its work and frees its lock. C tries the lock first.
    await a.tick();
    expect(a.locks.held(dutyLockName('drain'))).toBeNull();
    await c.tick();
    expect(hc.held).toBe(false);
    for (let i = 0; i < 3; i += 1) await second(w, [b, c]);
    expect([hb.held, hb.lockHeld, hc.held]).toEqual([true, true, false]);
    expect(hb.epoch).toBe(2);
  });

  for (const quiet of [0, 1, 2, 4]) {
    it(`I-4: a killed lock holder's duty still moves at the standby's next try, after at most two beats of watching (the try ${quiet} s after the last beat)`, async () => {
      const w = dutyWorld();
      const { a, b, hb } = await pair(w, 'events');
      // A is killed right after its beat (B read it in the same second); B tries `quiet` seconds later.
      await second(w, [a, b]);
      a.locks.close();
      for (let i = 0; i < quiet; i += 1) await second(w, [b]);
      await b.tick();
      let waited = 0;
      while (!hb.held && waited < 5) {
        await second(w, [b]);
        waited += 1;
      }
      expect([hb.held, hb.lockHeld, hb.takeovers, hb.epoch]).toEqual([true, true, 0, 2]);
      expect(quiet + waited).toBeLessThanOrEqual(Math.max(quiet, 2));
    });
  }

  it('DU-6: a retry that lands while a standby\'s beat reads the heartbeat waits for that beat, then tries: a killed holder\'s duty isn\'t held back a whole retry interval', async () => {
    const w = dutyWorld();
    let reading: Promise<void> | undefined;
    let open!: () => void;
    // B's heartbeat reads wait while `reading` is set: the beat's stat still on the I/O thread pool when the retry timer fires.
    const heartbeat: HeartbeatIo = {
      touch: (path, ms) => w.hb.touch(path, ms),
      mtimeMs: async (path) => {
        if (reading !== undefined) await reading;
        return w.hb.mtimeMs(path);
      },
      mtimeMsSync: (path) => w.hb.mtimeMsSync(path),
    };
    const a = w.copy(1);
    a.register('listener', recorder());
    await a.start();
    const b = w.copy(2, { heartbeat });
    const hb = b.register('listener', recorder());
    await b.start();
    for (let i = 0; i < 3; i += 1) await second(w, [a, b]);
    // A is killed right after a beat; B reads the heartbeat still for three beats.
    a.locks.close();
    for (let i = 0; i < 3; i += 1) await second(w, [b]);
    // B's next beat is reading the heartbeat when its retry comes.
    reading = new Promise<void>((resolve) => (open = resolve));
    const beating = b.beat();
    const trying = b.tick();
    await ticks();
    open();
    reading = undefined;
    await beating;
    await trying;
    expect([hb.held, hb.lockHeld, hb.takeovers, hb.epoch]).toEqual([true, true, 0, 2]);
  });

  it('a retry that lands while a holder\'s work checks itself at a beat waits for it, then reads the epoch: a lost duty is still noticed at that retry', async () => {
    const w = dutyWorld();
    let checking: Promise<void> | undefined;
    let open!: () => void;
    const work: DutyWork & { readonly events: string[] } = {
      events: [],
      start: () => undefined,
      stop: (reason) => void work.events.push(`stop ${reason}`),
      beat: () => checking,
    };
    const a = w.copy(1);
    const ha = a.register('listener', work);
    await a.start();
    // Another copy took the duty over (a newer epoch in the journal) while A wasn't looking.
    const key = dutyKey('listener');
    expect((await w.store.commit({ expect: { [key]: w.store.map.get(key)!.version }, put: { [key]: { v: 0, epoch: 2, writer: 2, at: w.wall } } })).ok).toBe(true);
    checking = new Promise<void>((resolve) => (open = resolve));
    const beating = a.beat();
    const trying = a.tick();
    await ticks();
    open();
    await beating;
    await trying;
    expect([ha.held, work.events]).toEqual([false, ['stop lost']]);
    expect(a.locks.held(dutyLockName('listener'))).toBeNull();
  });

  it('I-4: a copy starting after a killed holder watches a heartbeat written within two beats, then claims; one written longer ago it claims at once', async () => {
    const w = dutyWorld();
    const a = w.copy(1);
    a.register('sweep', recorder());
    a.register('compaction', recorder());
    await a.start();
    await a.beat();
    a.locks.close();
    const c = w.copy(3);
    const hs = c.register('sweep', recorder());
    await c.start();
    expect([hs.held, c.locks.held(dutyLockName('sweep'))]).toEqual([false, 'exclusive']);
    await second(w, [c]);
    expect(hs.held).toBe(false);
    await second(w, [c]);
    expect([hs.held, hs.lockHeld, hs.takeovers, hs.epoch]).toEqual([true, true, 0, 2]);
    // A's compaction heartbeat is now 3 s old (by the wall clock: this copy has never read it).
    w.wall += 1_000;
    const hc = c.register('compaction', recorder());
    await vi.waitFor(() => expect([hc.held, hc.epoch]).toEqual([true, 2]));
  });

  it('I-4 with I-9: a heartbeat this process wrote through the same I/O (startup\'s extend under the drain lock) is its own: its claim goes ahead at once; one another process wrote is watched', async () => {
    const w = dutyWorld();
    const file = heartbeatFile('/j', 'drain');
    /** One process's view of the shared heartbeat files: what it wrote through it, as the real I/O remembers. */
    const processIo = (): HeartbeatIo & { readonly wrote: (path: string) => number | undefined } => {
      const own = new Map<string, number>();
      return {
        touch: async (path, ms) => (await w.hb.touch(path, ms), void own.set(path, ms)),
        mtimeMs: (path) => w.hb.mtimeMs(path),
        mtimeMsSync: (path) => w.hb.mtimeMsSync(path),
        wrote: (path) => own.get(path),
      };
    };
    // Copy A's startup extend held the drain lock and beat, then released it; A's duties start right after.
    const ioA = processIo();
    await ioA.touch(file, w.wall);
    const a = w.copy(1, { heartbeat: ioA });
    const ha = a.register('drain', recorder());
    await a.start();
    expect([ha.held, ha.lockHeld]).toEqual([true, true]);
    // Copy B's extend beat just now and B exited: copy C, starting at once, watches that beat before it claims.
    await a.stop();
    const ioB = processIo();
    await ioB.touch(file, w.wall);
    const c = w.copy(3, { heartbeat: processIo() });
    const hc = c.register('drain', recorder());
    await c.start();
    expect([hc.held, c.locks.held(dutyLockName('drain'))]).toEqual([false, 'exclusive']);
    await second(w, [c]);
    await second(w, [c]);
    expect([hc.held, hc.lockHeld, hc.epoch]).toEqual([true, true, 2]);
  });

  for (const step of [-2_600, -15_000, 20_000]) {
    it(`I-6: a paused holder is taken over after 15 s of steady time whatever the wall clock does (a ${step > 0 ? '+' : ''}${step / 1000} s step)`, async () => {
      const w = dutyWorld();
      const { b, hb } = await pair(w);
      // A pauses right after a beat (B read it in the same second); 8 s later the wall clock steps.
      const took = await untilHeld(w, b, hb, 40, (i) => (i === 8 ? w.stepWall(step) : undefined));
      expect(took).toBeGreaterThanOrEqual(15_000);
      expect(took).toBeLessThanOrEqual(17_000);
      expect(hb.takeovers).toBe(1);
    });
  }

  it('I-6: a holder that stalls 6 s while the wall clock steps 20 s forward isn\'t taken over', async () => {
    const w = dutyWorld();
    const { a, b, hb } = await pair(w);
    // A stalls right after a beat. B tries half a second later and again 5 s after that; the wall clock steps in between.
    w.wall += 500;
    await b.tick();
    w.wall += 500;
    await b.beat();
    w.wall += 1_000;
    w.stepWall(20_000);
    for (let i = 0; i < 3; i += 1) {
      w.wall += 1_000;
      await b.beat();
    }
    w.wall += 500;
    await b.tick();
    expect(hb.held).toBe(false);
    // A beats again 6 s after it stalled.
    w.wall += 500;
    for (let i = 0; i < 20; i += 1) await second(w, [a, b], [b]);
    expect([hb.held, hb.takeovers]).toEqual([false, 0]);
  });

  it('I-6: a standby that has just started waits the full liveness timeout of its own looking, even behind a heartbeat written long ago', async () => {
    const w = dutyWorld();
    w.hb.times.set(heartbeatFile('/j', 'sweep'), w.wall - 3_600_000);
    // A copy stuck before its claim holds the lock.
    expect(w.table.provider().tryExclusive(dutyLockName('sweep'))).toBe(true);
    const b = w.copy(2);
    const hb = b.register('sweep', recorder());
    await b.start();
    const took = await untilHeld(w, b, hb);
    expect(took).toBeGreaterThanOrEqual(15_000);
    expect(took).toBeLessThanOrEqual(16_000);
  });

  it('I-6: every beat moves the heartbeat, on a wall clock that stands still or steps back: a live holder isn\'t taken over', async () => {
    const w = dutyWorld();
    let wall = w.wall;
    const { a, b, hb } = await pair(w, 'compaction', { a: { wallNow: () => wall } });
    for (let i = 0; i < 40; i += 1) {
      if (i === 20) wall -= 30_000;
      await second(w, [a, b], [a, b]);
    }
    expect([hb.held, hb.takeovers]).toEqual([false, 0]);
  });

  it('I-6: a clean stop\'s 0 still lets a standby take over behind a paused copy\'s lock within a retry; a 0 a live holder overwrites at its next beat moves nothing', async () => {
    const w = dutyWorld();
    const file = heartbeatFile('/j', 'drain');
    const { b, hb } = await pair(w);
    expect(await untilHeld(w, b, hb)).toBeLessThanOrEqual(17_000);
    // B stops cleanly while A, paused, still holds the lock: B's epoch is current, so the heartbeat goes back to 0.
    await b.stop();
    expect(w.hb.times.get(file)).toBe(0);
    const c = w.copy(3);
    const hc = c.register('drain', recorder());
    await c.start();
    expect(await untilHeld(w, c, hc)).toBeLessThanOrEqual(5_000);
    expect(hc.takeovers).toBe(1);
    // C is a live holder (lockless): a 0 written over its heartbeat is gone at its next beat; D takes nothing over.
    const d = w.copy(4);
    const hd = d.register('drain', recorder());
    await d.start();
    w.hb.times.set(file, 0);
    await d.tick();
    for (let i = 0; i < 20; i += 1) await second(w, [c, d], [c, d]);
    expect([hd.held, hc.held]).toEqual([false, true]);
  });

  it('I-8: a heartbeat file no copy can write moves nothing: no takeover, no ping-pong, one line per duty in each copy; once it can be written, a takeover goes ahead', async () => {
    const w = dutyWorld();
    const file = heartbeatFile('/j', 'events');
    // A clean stop left it at 0; now no copy can write it (another OS user's file, a read-only disk).
    w.hb.times.set(file, 0);
    w.hb.failTouch = true;
    const a = w.copy(1);
    const ha = a.register('events', recorder());
    await a.start();
    // Through the lock, a failed write doesn't stop the claim.
    expect(ha.held).toBe(true);
    const b = w.copy(2);
    const hb = b.register('events', recorder());
    await b.start();
    for (let i = 0; i < 60; i += 1) await second(w, [a, b], [a, b]);
    expect([ha.held, ha.epoch, hb.held, hb.takeovers]).toEqual([true, 1, false, 0]);
    const line = "MCPack: the events duty's heartbeat file can't be written (EIO). Until it can, this copy takes the duty over from no other copy, and while it holds the duty another copy may take it over. Check the owner and permissions of /j/duties/events.hb.";
    expect(a.logs.filter((l) => l.includes('heartbeat file'))).toEqual([line]);
    expect(b.logs.filter((l) => l.includes('heartbeat file'))).toEqual([line]);
    // Not latched: the file can be written again, and A has stopped beating (paused): B takes it over.
    w.hb.failTouch = false;
    expect(await untilHeld(w, b, hb)).toBeLessThanOrEqual(5_000);
    expect(hb.takeovers).toBe(1);
    expect(w.hb.times.get(file)).toBeGreaterThan(0);
  });

  it('N-1: a copy that lost its duty without noticing leaves the new holder\'s heartbeat alone when it stops cleanly; the holder sets it back to 0 at its own clean stop', async () => {
    const w = dutyWorld();
    const file = heartbeatFile('/j', 'drain');
    const { a, wa, b, hb } = await pair(w);
    expect(await untilHeld(w, b, hb)).toBeLessThanOrEqual(17_000);
    await second(w, [b]);
    const beat = w.hb.times.get(file);
    // A resumes and stops cleanly before its next retry: its work stops and its lock frees; B's heartbeat stays.
    await a.stop();
    expect(wa.events).toEqual(['start 1', 'stop stopped']);
    expect(a.locks.held(dutyLockName('drain'))).toBeNull();
    expect(w.hb.times.get(file)).toBe(beat);
    // A standby that takes the freed lock sees B beat and leaves the duty to it.
    const c = w.copy(3);
    const hc = c.register('drain', recorder());
    await c.start();
    for (let i = 0; i < 3; i += 1) await second(w, [b, c]);
    expect([hb.held, hb.lockHeld, hc.held]).toEqual([true, true, false]);
    // B stops cleanly: its epoch is current, so its heartbeat goes back to 0; C claims at its next try.
    await b.stop();
    expect(w.hb.times.get(file)).toBe(0);
    await c.tick();
    expect([hc.held, hc.epoch, hc.takeovers]).toEqual([true, 3, 0]);
  });

  it('I-4: a watching copy goes on at its retries too; a heartbeat it can\'t read while watching is claimed through, as before', async () => {
    const w = dutyWorld();
    const file = heartbeatFile('/j', 'events');
    // A holder that beat a moment ago died; B, never having read the heartbeat, takes the freed lock and watches.
    w.hb.times.set(file, w.wall);
    const b = w.copy(2);
    const hb = b.register('events', recorder());
    await b.start();
    expect([hb.held, b.locks.held(dutyLockName('events'))]).toEqual([false, 'exclusive']);
    // Its retries look again: still, but not yet for two beats.
    w.wall += 1_000;
    await b.tick();
    expect(hb.held).toBe(false);
    w.wall += 1_000;
    await b.tick();
    expect([hb.held, hb.lockHeld, hb.epoch]).toEqual([true, true, 1]);
    // C watches a fresh beat too; the heartbeat becomes unreadable: C claims through the lock it holds.
    await b.stop();
    w.hb.times.set(file, w.wall);
    const c = w.copy(3);
    const hc = c.register('events', recorder());
    await c.start();
    expect(hc.held).toBe(false);
    w.hb.failRead = true;
    await c.beat();
    w.hb.failRead = false;
    expect([hc.held, hc.lockHeld, hc.epoch]).toEqual([true, true, 2]);
  });

  it('I-6: a standby whose last try saw an older heartbeat takes over at a try at least two beats after the one that sees the still one; a beat before start or an unreadable heartbeat does nothing', async () => {
    const w = dutyWorld();
    const a = w.copy(1);
    a.register('sweep', recorder());
    await a.start();
    const b = w.copy(2);
    const hb = b.register('sweep', recorder());
    // Not started: its beats read nothing and try nothing.
    await b.beat();
    expect(b.locks.held(dutyLockName('sweep'))).toBeNull();
    await b.start();
    // A beats once more after B's first try, then pauses. B only beats (its reads see the newer time).
    await second(w, [a]);
    w.hb.failRead = true;
    await b.beat();
    w.hb.failRead = false;
    // B first reads the newer time at the first of these beats; 15 s later its beat tries.
    for (let i = 0; i < 16; i += 1) {
      w.wall += 1_000;
      await b.beat();
    }
    // Still for 15 s: the beat's try sees a pair its last try didn't, so it only notes it.
    expect(hb.held).toBe(false);
    w.wall += 1_000;
    await b.tick();
    expect(hb.held).toBe(false);
    w.wall += 1_000;
    await b.tick();
    expect([hb.held, hb.takeovers]).toEqual([true, 1]);
  });

  it('I-8 and N-1: a heartbeat write that throws at once is logged by its code; a clean stop that can\'t read the journal leaves the heartbeat alone', async () => {
    const w = dutyWorld();
    const failing: HeartbeatIo = {
      touch: () => {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      },
      mtimeMs: (path) => w.hb.mtimeMs(path),
    };
    const a = w.copy(1, { heartbeat: failing });
    const ha = a.register('compaction', recorder());
    await a.start();
    expect(ha.held).toBe(true);
    await a.beat();
    expect(a.logs).toEqual([
      "MCPack: the compaction duty's heartbeat file can't be written (EACCES). Until it can, this copy takes the duty over from no other copy, and while it holds the duty another copy may take it over. Check the owner and permissions of /j/duties/compaction.hb.",
    ]);
    const b = w.copy(2);
    const hbb = b.register('drain', recorder());
    await b.start();
    await b.beat();
    const beat = w.hb.times.get(heartbeatFile('/j', 'drain'));
    w.store.failing = true;
    await b.stop();
    w.store.failing = false;
    expect([hbb.held, w.hb.times.get(heartbeatFile('/j', 'drain'))]).toEqual([false, beat]);
  });

  it('C4: the lines name an unknown writer, a missing epoch record, and a failure that isn\'t an Error', async () => {
    expect(dutyTakeoverLine('sweep', 4, undefined, 15_049)).toBe("MCPack: took over the sweep duty at epoch 4 from a copy with no epoch record, whose heartbeat hadn't moved for 15.0 s.");
    expect(dutyTakeoverLine('sweep', 4, { v: 0, epoch: 3, writer: null, at: 1 }, 16_250)).toBe(
      "MCPack: took over the sweep duty at epoch 4 from writer unknown, whose heartbeat hadn't moved for 16.3 s.",
    );
    expect(dutyLostLine('listener', 2, { record: undefined })).toBe('MCPack: lost the listener duty: its epoch 2 is no longer in the journal; this copy stops its work and stands by.');
    expect(dutyLostLine('listener', 2, { record: { v: 0, epoch: 5, writer: null, at: 1 } })).toBe(
      'MCPack: lost the listener duty: its epoch 2 was replaced by epoch 5 (writer unknown); this copy stops its work and stands by.',
    );
    // A journal whose catch-up rejects with something other than an Error.
    const w = dutyWorld();
    const store: DutyStore = { ...w.store, catchUp: async () => (w.store.failing ? Promise.reject('disk gone') : undefined) };
    const a = w.copy(1, { store });
    a.register('events', recorder());
    await a.start();
    w.store.failing = true;
    await a.tick();
    w.store.failing = false;
    expect(a.logs).toEqual([
      "MCPack: gave up the events duty at epoch 1: the journal couldn't be read (disk gone); this copy stops its work and takes no duty until it can read the journal again.",
    ]);
    expect(dutyHeartbeatLine('drain', '/j/duties/drain.hb', 'EROFS')).toContain('(EROFS)');
  });

  it('C4: a takeover and a lost duty are logged with their epochs; a duty given up to a failed journal says so', async () => {
    const w = dutyWorld();
    const { a, b, hb } = await pair(w);
    expect(await untilHeld(w, b, hb)).toBe(15_000);
    expect(b.logs).toEqual(["MCPack: took over the drain duty at epoch 2 from writer 1, whose heartbeat hadn't moved for 15.0 s."]);
    await a.tick();
    expect(a.logs).toEqual(['MCPack: lost the drain duty: its epoch 1 was replaced by epoch 2 (writer 2); this copy stops its work and stands by.']);
    w.store.failing = true;
    await b.tick();
    expect(b.logs.at(-1)).toBe(
      "MCPack: gave up the drain duty at epoch 2: the journal couldn't be read (journal failed); this copy stops its work and takes no duty until it can read the journal again.",
    );
    expect(hb.held).toBe(false);
  });
});

// ─── A duty's fence across another copy's compaction (NEW-1) ─────────────────

describe("a duty's fence across another copy's compaction (NEW-1)", () => {
  /** Two copies on one journal: file stores and duties over one lock table, with injected heartbeat I/O and clocks. */
  async function twoCopies() {
    const dir = await prepareJournalDir(join(await tempRoot(), 'journal'), { fileOps: createFileOps() });
    const table = lockTable();
    const heartbeat = memoryHeartbeat();
    const clock = { wall: 1_000_000, mono: 0 };
    const copy = async () => {
      const store = createFileStateStore({ durableWaitTimeoutMs: 30_000, dir, fileOps: createFileOps(), locks: table.provider(), setting: SETTING, identity: IDENTITY, policyHash: POLICY });
      await store.open();
      cleanups.push(() => store.close());
      const logs: string[] = [];
      const duties = createDuties({
        journalDir: dir,
        locks: table.provider(),
        store,
        writer: () => store.writerNumber,
        gateNow: () => clock.wall,
        heartbeat,
        wallNow: () => clock.wall,
        monoNow: () => clock.mono,
        timers: false,
        log: (line) => void logs.push(line),
      });
      cleanups.push(() => duties.stop());
      return { store, duties, logs };
    };
    return { a: await copy(), b: await copy() };
  }

  const compact = async (store: FileStateStore, fence: Readonly<Record<string, number>>): Promise<void> => {
    for (let i = 0; i < 5; i += 1) expect((await store.commit({ put: { [`filler/${randomBytes(4).toString('hex')}`]: { i } } })).ok).toBe(true);
    await store.catchUp();
    expect(await store.compact({ eventsFloor: Number.MAX_SAFE_INTEGER, checkpoints: false, anchoredSeq: null, fence })).toMatchObject({ done: true });
  };

  /** Copy A holds compaction, copy B the sweep; B's fenced commit, then (`beatBefore`) a beat of B's; A compacts. */
  async function split(beatBefore = false) {
    const { a, b } = await twoCopies();
    const hc = a.duties.register('compaction', recorder());
    const hs = b.duties.register('sweep', recorder());
    await a.duties.start();
    await b.duties.start();
    expect([hc.held, hs.held]).toEqual([true, true]);
    let n = 0;
    const fenced = async (): Promise<boolean> => (await b.store.commit({ expect: { ...hs.fence()! }, put: { [`sweep/${(n += 1)}`]: { n } } })).ok;
    expect(await fenced()).toBe(true);
    if (beatBefore) await b.duties.beat();
    await compact(a.store, hc.fence()!);
    return { a, b, hs, fenced };
  }

  const FENCE_LINE =
    "MCPack: warning: the sweep duty's fence went stale while this copy held it (epoch 1): its epoch record was restated under a new version, as another copy's compaction does, so commits made with the old fence may have been refused. The fence is renewed; this is logged once while this copy holds the duty.";

  it('NEW-1: duties split across two copies; one compacts; the other\'s fenced commits are refused until its next retry renews the fence (same epoch, the restated version), then go through; a refusal nobody reported logs nothing (carry 27)', async () => {
    const { a, b, hs, fenced } = await split();
    // B reads the restated journal, where its duty record has a new version: its fenced commit is refused.
    expect(await fenced()).toBe(false);
    // B's next retry renews the fence: still epoch 1, still held, and its commits go through again.
    await b.duties.tick();
    expect([hs.held, hs.epoch, hs.takeovers]).toEqual([true, 1, 0]);
    expect(await fenced()).toBe(true);
    // The refusal wasn't reported to the duty (`fenceRefused`), so the renewal is silent: the warning is exact.
    expect(b.logs).toEqual([]);
    expect(dutyFenceLine('sweep', 1)).toBe(FENCE_LINE);
    expect(a.logs).toEqual([]);
  });

  it('NEW-1: a commit refused for a stale fence has read the restated journal, so the holder\'s next beat renews the fence without a catch-up', async () => {
    const { b, fenced } = await split();
    expect(await fenced()).toBe(false);
    const catchUp = vi.spyOn(b.store, 'catchUp');
    await b.duties.beat();
    expect(catchUp).not.toHaveBeenCalled();
    expect(await fenced()).toBe(true);
    // Not reported to the duty: renewed silently (carry 27).
    expect(b.logs).toEqual([]);
  });

  it('NEW-1: a compaction while the holder commits nothing (no fence handed out since its last beat) renews the fence silently', async () => {
    const { b, hs } = await split(true);
    await b.store.catchUp();
    await b.duties.tick();
    expect((await b.store.commit({ expect: { ...hs.fence()! }, put: { quiet: 1 } })).ok).toBe(true);
    expect(b.logs).toEqual([]);
  });

  it('NEW-1: the warning is logged once per claim: a second restatement while held logs nothing; a new claim may log again', async () => {
    const w = dutyWorld();
    const b = w.copy(2);
    const hs = b.register('sweep', recorder());
    await b.start();
    const key = dutyKey('sweep');
    /** Another copy's compaction, as this copy reads it: the same record under a new version. */
    const restate = (): void => {
      const found = w.store.map.get(key)!;
      w.store.map.set(key, { version: found.version + 100, value: found.value });
    };
    /** A commit made with the fence after a restatement: refused on the fence key, and reported, as the duty's work does (carry 27). */
    const refusedAndReported = async (): Promise<void> => {
      const fence = hs.fence()!;
      restate();
      expect(await w.store.commit({ expect: { ...fence }, put: { [`sweep/${randomBytes(4).toString('hex')}`]: 1 } })).toEqual({ ok: false, conflict: `version:${key}` });
      hs.fenceRefused(fence);
      await ticks();
    };
    await refusedAndReported();
    expect(hs.fence()).toEqual({ [key]: w.store.map.get(key)!.version });
    await refusedAndReported();
    expect(hs.fence()).toEqual({ [key]: w.store.map.get(key)!.version });
    expect(b.logs.filter((line) => line.includes('fence went stale'))).toHaveLength(1);
    // B loses the duty and claims it again (epoch 3): the next stale fence is logged again.
    const found = w.store.map.get(key)!;
    w.store.map.set(key, { version: found.version + 1, value: { v: 0, epoch: 2, writer: 7, at: 1 } });
    await b.tick();
    expect(hs.held).toBe(false);
    await b.tick();
    expect([hs.held, hs.epoch]).toEqual([true, 3]);
    await refusedAndReported();
    expect(b.logs.filter((line) => line.includes('fence went stale'))).toEqual([
      "MCPack: warning: the sweep duty's fence went stale while this copy held it (epoch 1): its epoch record was restated under a new version, as another copy's compaction does, so commits made with the old fence may have been refused. The fence is renewed; this is logged once while this copy holds the duty.",
      "MCPack: warning: the sweep duty's fence went stale while this copy held it (epoch 3): its epoch record was restated under a new version, as another copy's compaction does, so commits made with the old fence may have been refused. The fence is renewed; this is logged once while this copy holds the duty.",
    ]);
  });

  it('NEW-1: the same epoch under another writer is not this copy\'s claim: the holder gives the duty up', async () => {
    const { b } = await twoCopies();
    const work = recorder();
    const hs = b.duties.register('sweep', work);
    await b.duties.start();
    const key = dutyKey('sweep');
    const found = (await b.store.get<unknown>(key))!;
    expect((await b.store.commit({ expect: { [key]: found.version }, put: { [key]: { ...(found.value as object), writer: 99 } } })).ok).toBe(true);
    await b.duties.beat();
    expect(hs.held).toBe(true);
    await b.duties.tick();
    expect([hs.held, work.events]).toEqual([false, ['start 1', 'stop lost']]);
    expect(b.logs).toEqual(['MCPack: lost the sweep duty: its epoch 1 was replaced by epoch 1 (writer 99); this copy stops its work and stands by.']);
  });

  // ── Carry 27 (D-20-18): a refused fence is re-read at once ──

  it('carry 27: refusedOnFence: a refused commit whose conflict names one of the fence\'s keys', () => {
    const key = dutyKey('drain');
    expect(refusedOnFence({ [key]: 4 }, { ok: false, conflict: `version:${key}` })).toBe(true);
    expect(refusedOnFence({ [key]: 4 }, { ok: false, conflict: 'version:mcpack/sink' })).toBe(false);
    expect(refusedOnFence({ [key]: 4 }, { ok: false, conflict: 'durable_timeout' })).toBe(false);
    expect(refusedOnFence({ [key]: 4 }, { ok: true })).toBe(false);
    expect(refusedOnFence({}, { ok: false, conflict: `version:${key}` })).toBe(false);
  });

  it('carry 27: a fenced commit refused on its fence key and reported renews the fence within one event-loop turn, with no beat, no retry and no catch-up; one warning', async () => {
    const { a, b, hs } = await split();
    const key = dutyKey('sweep');
    const catchUp = vi.spyOn(b.store, 'catchUp');
    const fence = hs.fence()!;
    // The duties' timers are off: no beat and no retry runs unless the test calls one.
    expect(await b.store.commit({ expect: { ...fence }, put: { 'sweep/refused': 1 } })).toMatchObject({ ok: false, conflict: `version:${key}` });
    hs.fenceRefused(fence);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const restated = (await b.store.get<unknown>(key))!.version;
    expect(restated).not.toBe(fence[key]);
    expect(hs.fence()).toEqual({ [key]: restated });
    expect(catchUp).not.toHaveBeenCalled();
    expect((await b.store.commit({ expect: { ...hs.fence()! }, put: { 'sweep/after': 1 } })).ok).toBe(true);
    expect([hs.held, hs.epoch, hs.takeovers, hs.fenceRefusals]).toEqual([true, 1, 0, 1]);
    expect(b.logs).toEqual([FENCE_LINE]);
    expect(a.logs).toEqual([]);
  });

  it('carry 27: the warning is exact: fences handed out before a restatement with no refusal renew silently; a refusal the fence didn\'t cause changes nothing; one refusal episode reported twice logs once', async () => {
    const w = dutyWorld();
    const b = w.copy(2);
    const hs = b.register('sweep', recorder());
    await b.start();
    const key = dutyKey('sweep');
    const restate = (): void => {
      const found = w.store.map.get(key)!;
      w.store.map.set(key, { version: found.version + 100, value: found.value });
    };
    // Fences handed out only to check the duty is held (the sweep timer, the compaction tick), then a restatement:
    // the beat renews the fence, and nothing was refused, so nothing is logged (the inferred case is gone).
    hs.fence();
    hs.fence();
    restate();
    await b.beat();
    expect(hs.fence()).toEqual({ [key]: w.store.map.get(key)!.version });
    restate();
    await b.tick();
    expect(hs.fence()).toEqual({ [key]: w.store.map.get(key)!.version });
    expect([b.logs, hs.fenceRefusals]).toEqual([[], 0]);
    // A refusal on the fence key that the fence didn't cause (a batch it shared the key with failed): the record still
    // has the fence's version, so nothing is renewed, counted or logged.
    const current = hs.fence()!;
    hs.fenceRefused(current);
    await ticks();
    expect([hs.fence(), b.logs, hs.fenceRefusals]).toEqual([current, [], 0]);
    // Two commits in flight with the fence, both refused after a restatement and both reported: one line.
    restate();
    const refused = { ok: false, conflict: `version:${key}` };
    expect(await Promise.all([1, 2].map((n) => w.store.commit({ expect: { ...current }, put: { [`sweep/${n}`]: n } })))).toEqual([refused, refused]);
    hs.fenceRefused(current);
    hs.fenceRefused(current);
    await ticks();
    expect(hs.fence()).toEqual({ [key]: w.store.map.get(key)!.version });
    expect([b.logs, hs.fenceRefusals]).toEqual([[dutyFenceLine('sweep', 1)], 2]);
    // A report naming another duty's key, or none, is not this duty's refusal.
    hs.fenceRefused({ [dutyKey('drain')]: 1 });
    hs.fenceRefused({});
    await ticks();
    expect(hs.fenceRefusals).toBe(2);
  });

  it('carry 27: a refusal whose re-read finds another copy\'s claim gives the duty up at once, before any retry; a report while not held, or of an earlier claim\'s fence, does nothing', async () => {
    const w = dutyWorld();
    const b = w.copy(2);
    const work = recorder();
    const hs = b.register('sweep', work);
    await b.start();
    const key = dutyKey('sweep');
    const first = hs.fence()!;
    // Another copy took the duty (epoch 2), as this copy's view shows it after its refused commit.
    const found = w.store.map.get(key)!;
    w.store.map.set(key, { version: found.version + 1, value: { v: 0, epoch: 2, writer: 7, at: 1 } });
    hs.fenceRefused(first);
    await ticks();
    expect([hs.held, work.events, hs.fenceRefusals]).toEqual([false, ['start 1', 'stop lost'], 1]);
    expect(b.locks.held(dutyLockName('sweep'))).toBeNull();
    expect(b.logs).toEqual(['MCPack: lost the sweep duty: its epoch 1 was replaced by epoch 2 (writer 7); this copy stops its work and stands by.']);
    // Not held: a late report does nothing.
    hs.fenceRefused(first);
    await ticks();
    expect([b.logs.length, hs.fenceRefusals]).toEqual([1, 1]);
    // It claims again (epoch 3). A report of the first claim's fence, after a restatement, is no refusal of this claim's.
    await b.tick();
    expect([hs.held, hs.epoch]).toEqual([true, 3]);
    const mine = w.store.map.get(key)!;
    w.store.map.set(key, { version: mine.version + 100, value: mine.value });
    hs.fenceRefused(first);
    await ticks();
    expect([hs.held, hs.fence(), b.logs.length, hs.fenceRefusals]).toEqual([true, { [key]: mine.version }, 1, 1]);
    // The same epoch under another writer is another copy's claim too (the rule retry() and the beat use).
    const now = hs.fence()!;
    w.store.map.set(key, { version: mine.version + 101, value: { ...(mine.value as object), writer: 99 } });
    hs.fenceRefused(now);
    await ticks();
    expect([hs.held, work.events, hs.fenceRefusals]).toEqual([false, ['start 1', 'stop lost', 'start 3', 'stop lost'], 2]);
    expect(b.logs.at(-1)).toBe('MCPack: lost the sweep duty: its epoch 3 was replaced by epoch 3 (writer 99); this copy stops its work and stands by.');
  });

  it('carry 27: one operation per duty: a refusal reported while a beat runs is re-read after it; a retry that lands while the re-read runs waits for it, then runs', async () => {
    const w = dutyWorld();
    const key = dutyKey('drain');
    const calls: string[] = [];
    let gate: Promise<void> | undefined;
    const store: DutyStore = {
      ...w.store,
      get: async <T,>(k: string) => {
        calls.push('get');
        if (gate !== undefined) await gate;
        return w.store.get<T>(k);
      },
      catchUp: async () => {
        calls.push('catchUp');
      },
    };
    const b = w.copy(2, { store });
    const hd = b.register('drain', recorder());
    await b.start();
    const fence = hd.fence()!;
    const found = w.store.map.get(key)!;
    w.store.map.set(key, { version: found.version + 100, value: found.value });
    // A beat starts and waits in its read of the record; the refusal is reported meanwhile.
    let open!: () => void;
    gate = new Promise<void>((resolve) => (open = resolve));
    calls.length = 0;
    const beating = b.beat();
    await ticks();
    hd.fenceRefused(fence);
    await ticks();
    expect(calls).toEqual(['get']);
    open();
    await beating;
    await ticks();
    // The beat renewed the fence (silently); the re-read after it found the refused fence stale: one line.
    expect(calls).toEqual(['get', 'get']);
    expect(hd.fence()).toEqual({ [key]: found.version + 100 });
    expect([b.logs, hd.fenceRefusals]).toEqual([[dutyFenceLine('drain', 1)], 1]);
    // A re-read waits in its read; a retry lands meanwhile: it waits for the re-read, then catches up and reads.
    gate = new Promise<void>((resolve) => (open = resolve));
    w.store.map.set(key, { version: found.version + 200, value: found.value });
    calls.length = 0;
    hd.fenceRefused(hd.fence()!);
    await ticks();
    const retrying = b.tick();
    await ticks();
    expect(calls).toEqual(['get']);
    open();
    await retrying;
    expect(calls).toEqual(['get', 'catchUp', 'get']);
    expect([hd.held, hd.fence(), hd.fenceRefusals]).toEqual([true, { [key]: found.version + 200 }, 2]);
  });

  it('carry 27: a re-read that can\'t read the record changes nothing; the next retry acts on the journal as before', async () => {
    const w = dutyWorld();
    const key = dutyKey('sweep');
    let failGet = false;
    const store: DutyStore = {
      ...w.store,
      get: async <T,>(k: string) => {
        if (failGet) throw new Error('journal failed');
        return w.store.get<T>(k);
      },
    };
    const b = w.copy(2, { store });
    const hs = b.register('sweep', recorder());
    await b.start();
    const fence = hs.fence()!;
    const found = w.store.map.get(key)!;
    w.store.map.set(key, { version: found.version + 100, value: found.value });
    failGet = true;
    hs.fenceRefused(fence);
    await ticks();
    expect([hs.held, hs.fence(), hs.fenceRefusals, b.logs]).toEqual([true, fence, 0, []]);
    failGet = false;
    await b.tick();
    expect([hs.held, hs.fence(), b.logs]).toEqual([true, { [key]: found.version + 100 }, []]);
  });

  it('carry 27: a re-read waiting behind a beat while the duty is unregistered does nothing', async () => {
    const w = dutyWorld();
    let gate: Promise<void> | undefined;
    const reads: string[] = [];
    const store: DutyStore = {
      ...w.store,
      get: async <T,>(k: string) => {
        reads.push(k);
        if (gate !== undefined) await gate;
        return w.store.get<T>(k);
      },
    };
    const b = w.copy(2, { store });
    const work = recorder();
    const hs = b.register('sweep', work);
    await b.start();
    const fence = hs.fence()!;
    let open!: () => void;
    gate = new Promise<void>((resolve) => (open = resolve));
    reads.length = 0;
    const beating = b.beat();
    await ticks();
    hs.fenceRefused(fence);
    const unregistering = b.unregister('sweep');
    open();
    await Promise.all([beating, unregistering]);
    await ticks();
    // The beat's read only: the re-read found the duty removed; the stop's own read (N-1) came after.
    expect(reads.filter((k) => k === dutyKey('sweep'))).toHaveLength(2);
    expect([hs.held, work.events, hs.fenceRefusals, b.logs]).toEqual([false, ['start 1', 'stop stopped'], 0, []]);
  });

  // ── Carry 28 (20-10; 20-02 deviation 5): the compaction duty reports its refused fence too ──

  /** A copy's compaction work over its store: no timer (the test ticks it); due whenever the copy wrote after the last snapshot. */
  const compactionWork = (copy: { readonly store: FileStateStore; readonly logs: string[] }) =>
    createCompactionDuty({
      store: copy.store,
      deployment: 'du-test',
      subscribers: () => [],
      gateNow: () => copy.store.clock.now(),
      policyHash: POLICY,
      timers: false,
      sizeTrigger: { atBytes: 0, snapshotFactor: 0 },
      log: (line) => void copy.logs.push(line),
    });

  /** The sink has every evidence record `store` has read: the position the drain records. */
  const ackSink = async (store: FileStateStore): Promise<void> => {
    await store.catchUp();
    const last = (await store.readAfter(0, { limit: 100_000 })).flatMap((r) => (r.kind === 'evidence' ? [r.record] : [])).at(-1)!;
    const current = await store.get<unknown>(SINK_POSITION_KEY);
    const position = { v: 0, evidenceSeq: last.evidenceSeq, seq: last.seq };
    expect((await store.commit({ expect: { [SINK_POSITION_KEY]: current?.version ?? 0 }, put: { [SINK_POSITION_KEY]: position } })).ok).toBe(true);
  };

  it('carry 28 (20-10): the compaction duty reports its compaction refused on a fence another copy\'s compaction restated: the fence is renewed at once and counted, the warning logged once; its next look compacts', async () => {
    const { a, b } = await twoCopies();
    const work = compactionWork(b);
    const hc = b.duties.register('compaction', work);
    await b.duties.start();
    expect([hc.held, hc.epoch]).toEqual([true, 1]);
    // Another copy compacts (A's store, as a compaction holder's would; the sink has every record, so no kept file):
    // B's duty record is restated under a new version.
    await ackSink(a.store);
    await compact(a.store, {});
    // B writes after the snapshot: its duty's next look finds a compaction due and asks for it under its fence.
    expect((await b.store.commit({ put: { 'after/1': 1 } })).ok).toBe(true);
    const key = dutyKey('compaction');
    const fence = hc.fence()!;
    // The duties' timers are off: no beat and no retry runs unless the test calls one.
    await work.tick();
    await ticks();
    const restated = (await b.store.get<unknown>(key))!.version;
    expect(restated).not.toBe(fence[key]);
    expect(hc.fence()).toEqual({ [key]: restated });
    expect([hc.held, hc.epoch, hc.takeovers, hc.fenceRefusals]).toEqual([true, 1, 0, 1]);
    expect(b.store.journalMetrics().compactions).toBe(0);
    expect(b.logs).toEqual([dutyFenceLine('compaction', 1)]);
    // Its next look compacts under the renewed fence; nothing more is counted or logged.
    await work.tick();
    expect(b.store.journalMetrics().compactions).toBe(1);
    expect([hc.held, hc.fenceRefusals, b.logs.length]).toEqual([true, 1, 1]);
  });

  it('carry 28 (20-10): the compaction duty reports its settle commit refused because another copy claimed the duty: the re-read gives the duty up at once, before any retry, and counts it', async () => {
    const { a, b } = await twoCopies();
    const work = compactionWork(b);
    const hc = b.duties.register('compaction', work);
    await b.duties.start();
    // Another copy compacts with evidence unsent (a kept file waits for the sink); then the sink has it all.
    await compact(a.store, {});
    await ackSink(b.store);
    // Another copy claims the duty (epoch 2) before B's next look: B's settle commit is refused on its fence.
    const key = dutyKey('compaction');
    await a.store.catchUp();
    const found = (await a.store.get<unknown>(key))!;
    const claim = { v: 0 as const, epoch: 2, writer: a.store.writerNumber!, at: 1 };
    expect((await a.store.commit({ expect: { [key]: found.version }, put: { [key]: claim } })).ok).toBe(true);
    await work.tick();
    await ticks();
    expect([hc.held, work.held, hc.takeovers, hc.fenceRefusals]).toEqual([false, false, 0, 1]);
    expect(b.logs).toEqual([dutyLostLine('compaction', 1, { record: claim })]);
    // B settled nothing: the kept file still waits for its settle.
    expect(readCompactionRecord((await b.store.get<unknown>(COMPACTION_KEY))!.value)!.kept).not.toBeNull();
  });

  // ── Carry 24 (Gemini R-4): epochCurrent compares epoch and writer ──

  it('carry 24 (R-4): epochCurrent compares epoch and writer: a holder whose epoch the journal shows under another writer leaves the heartbeat alone at its clean stop', async () => {
    const w = dutyWorld();
    const file = heartbeatFile('/j', 'drain');
    const key = dutyKey('drain');
    const b = w.copy(2);
    const hb = b.register('drain', recorder());
    await b.start();
    w.wall += 1_000;
    await b.beat();
    const beat = w.hb.times.get(file);
    expect(beat).toBe(w.wall);
    // The journal now has epoch 1 under writer 99: not this copy's claim. A clean stop before its next retry.
    const found = w.store.map.get(key)!;
    w.store.map.set(key, { version: found.version + 1, value: { ...(found.value as object), writer: 99 } });
    await b.stop();
    expect([hb.held, w.hb.times.get(file)]).toEqual([false, beat]);
    // Its own record (epoch and writer) is current: a clean stop sets the heartbeat back to 0, as before (N-1).
    const c = w.copy(3);
    const hc = c.register('events', recorder());
    await c.start();
    await c.stop();
    expect([hc.held, w.hb.times.get(heartbeatFile('/j', 'events'))]).toEqual([false, 0]);
  });
});

// ─── Hold-event delivery: the tail (DU-3) ────────────────────────────────────

interface Journal {
  readonly dir: string;
  readonly store: FileStateStore;
}

async function fileStore(dir?: string): Promise<Journal> {
  const root = dir ?? (await prepareJournalDir(join(await tempRoot(), 'journal'), { fileOps: createFileOps() }));
  const store = createFileStateStore({ durableWaitTimeoutMs: 30_000, dir: root, fileOps: createFileOps(), locks: lockTable().provider(), setting: SETTING, identity: IDENTITY, policyHash: POLICY });
  await store.open();
  cleanups.push(() => store.close());
  return { dir: root, store };
}

describe('hold-event delivery tails the journal (D-19-23)', () => {
  it('DU-3: delivery reads only entries after its position, never scanning outbox/, across a restart', async () => {
    const { store } = await fileStore();
    const ring = testRing();
    let n = 0;
    const emit = async (holdId: string): Promise<void> => {
      n += 1;
      const event = buildHoldEvent({ eventId: `evt_${n}`, type: 'hold.created', holdId, kind: 'call', status: 'pending', approverRole: 'finance', at: 1 });
      const key = holdKeyOf(ring, holdId);
      const done = await store.commit(withRecords({ put: { [key]: { kind: 'call', tool: 't', approverRole: 'finance', tenant: 'corp/t1' }, other: n } }, { events: [event] }));
      expect(done.ok).toBe(true);
    };
    const seen: string[] = [];
    const subscriber: HoldEventSubscriber = {
      name: 'fin',
      scope: { tenant: 'corp/t1', roles: ['finance'] },
      deliver: async ({ events }) => {
        seen.push(...events.map((e) => e.eventId));
        return { ackedThroughSeq: events.at(-1)?.seq ?? 0 };
      },
    };
    const scans: string[] = [];
    const watched: StateStore = Object.assign(Object.create(store) as StateStore, {
      scan: (prefix: string, o?: Parameters<StateStore['scan']>[1]) => {
        scans.push(prefix);
        return store.scan(prefix, o);
      },
    });
    const reads: number[] = [];
    const tail = {
      catchUp: () => store.catchUp(),
      readAfter: (seq: number, o?: { readonly limit?: number }) => {
        reads.push(seq);
        return store.readAfter(seq, o);
      },
      untilOnDisk: (seq: number) => store.untilOnDisk(seq),
    };
    await emit('hold_1');
    await emit('hold_2');
    const first = createHoldEventDelivery(watched, [subscriber], { contentKey: () => ring, now: () => 2, tail, pollIntervalMs: 60_000 });
    await first.start();
    await vi.waitFor(() => expect(seen).toEqual(['evt_1', 'evt_2']));
    await vi.waitFor(async () => expect((await store.get<{ seq: number }>(`${CURSOR_PREFIX}fin`))?.value.seq).toBeGreaterThan(0));
    const acked = (await store.get<{ seq: number }>(`${CURSOR_PREFIX}fin`))!.value.seq;
    await first.stop();
    expect(reads[0]).toBe(0);
    // A restart: the new duty reads only after the stored position.
    await emit('hold_3');
    reads.length = 0;
    const second = createHoldEventDelivery(watched, [subscriber], { contentKey: () => ring, now: () => 2, tail, pollIntervalMs: 60_000 });
    await second.start();
    await vi.waitFor(() => expect(seen).toEqual(['evt_1', 'evt_2', 'evt_3']));
    expect(reads[0]).toBe(acked);
    expect(second.status().readThroughSeq).toBe(store.headSeq);
    await second.stop();
    expect(scans.filter((p) => p.startsWith('outbox'))).toEqual([]);
    // Pruning's input: the lowest position the configured subscribers acknowledged; others are ignored.
    await store.commit({ put: { [`${CURSOR_PREFIX}gone`]: { v: 1, seq: 1 } } });
    expect(await outboxRetention(store, ['fin'])).toEqual({ ackedThroughSeq: (await store.get<{ seq: number }>(`${CURSOR_PREFIX}fin`))!.value.seq, subscribers: { fin: (await store.get<{ seq: number }>(`${CURSOR_PREFIX}fin`))!.value.seq } });
    expect((await outboxRetention(store, ['fin', 'new'])).ackedThroughSeq).toBe(0);
    expect(await outboxRetention(store, [])).toEqual({ ackedThroughSeq: 0, subscribers: {} });
  });

  it('suspended, the duty delivers nothing; started again it reads the stored positions; with no fence it stores none; a long tail is read in pages', async () => {
    const ring = testRing();
    const records: JournalRecord[] = [];
    let seq = 0;
    const holds = new Map<string, unknown>();
    const store: StateStore = {
      durability: 'durable',
      sharing: 'host',
      open: async () => ({ status: 'clean', headSeq: 0 }) as never,
      getMany: async () => [],
      get: async <T>(key: string) => {
        if (holds.has(key)) return { version: 1, value: holds.get(key) } as Versioned<T>;
        return undefined;
      },
      commit: async () => ({ ok: true }),
      scan: async function* () {
        // never used with a tail
      },
      close: async () => undefined,
    };
    const push = (holdId: string, extra = 0): void => {
      for (let i = 0; i < extra; i += 1) records.push({ v: 0, kind: 'state', seq: (seq += 1), key: `k${seq}`, value: 1 } as unknown as JournalRecord);
      seq += 1;
      records.push({ v: 0, kind: 'event', seq, event: buildHoldEvent({ eventId: `evt_${seq}`, type: 'hold.created', holdId, kind: 'call', status: 'pending', approverRole: 'finance', at: 1 }) } as unknown as JournalRecord);
      holds.set(holdKeyOf(ring, holdId), { kind: 'call', tool: 't', approverRole: 'finance', tenant: 'corp/t1' });
    };
    // A malformed event record is counted.
    seq += 1;
    records.push({ v: 0, kind: 'event', seq, event: { seq, nope: true } } as unknown as JournalRecord);
    push('hold_a', 1_030);
    const tail = {
      catchUp: async () => undefined,
      untilOnDisk: async () => true,
      readAfter: async (after: number, o?: { readonly limit?: number }) => records.filter((r) => (r as { seq: number }).seq > after).slice(0, o?.limit ?? 1024),
    };
    const got: string[] = [];
    let fenced: Readonly<Record<string, number>> | null = { 'mcpack/duty/events': 5 };
    const d = createHoldEventDelivery(
      store,
      [{ name: 'fin', scope: { tenant: 'corp/t1', roles: ['finance'] }, deliver: async ({ events }) => (got.push(...events.map((e) => e.holdId)), { ackedThroughSeq: events.at(-1)?.seq ?? 0 }) }],
      { contentKey: () => ring, now: () => 2, tail, fence: () => fenced, pollIntervalMs: 60_000 },
    );
    const commits: CommitBatch[] = [];
    store.commit = async (batch) => (commits.push(batch), { ok: true });
    await d.start();
    await vi.waitFor(() => expect(got).toEqual(['hold_a']));
    await vi.waitFor(() => expect(commits).toHaveLength(1));
    expect(commits[0]!.expect).toEqual({ 'mcpack/duty/events': 5, [`${CURSOR_PREFIX}fin`]: 0 });
    expect(d.status().malformed).toBe(1);
    // Suspended: nothing more is read or delivered.
    await d.suspend();
    push('hold_b');
    await d.poll();
    expect(got).toEqual(['hold_a']);
    // Started again without the duty's fence: delivered, but no position is stored (counted).
    fenced = null;
    await d.start();
    await vi.waitFor(() => expect(got).toEqual(['hold_a', 'hold_a', 'hold_b']));
    await vi.waitFor(() => expect(d.status().cursorFailures).toBe(1));
    expect(commits).toHaveLength(1);
    await d.stop();
    await d.suspend();
  });

  it('carry 27: a position commit refused on the duty\'s fence key is reported, and the next attempt carries the renewed fence; a refusal on the position\'s own key is not reported', async () => {
    const ring = testRing();
    const fenceKey = dutyKey('events');
    const cursorKey = `${CURSOR_PREFIX}fin`;
    const holds = new Map<string, unknown>();
    const state = new Map<string, Versioned<unknown>>([[fenceKey, { version: 6, value: { v: 0, epoch: 1, writer: 2, at: 1 } }]]);
    const commits: CommitBatch[] = [];
    /** One refusal on the cursor's own key, as when another write raced it. */
    let raceCursor = false;
    const store: StateStore = {
      durability: 'durable',
      sharing: 'host',
      open: async () => ({ status: 'clean', headSeq: 0 }) as never,
      getMany: async () => [],
      get: async <T>(key: string) => (holds.has(key) ? ({ version: 1, value: holds.get(key) } as Versioned<T>) : (state.get(key) as Versioned<T> | undefined)),
      commit: async (batch) => {
        commits.push(batch);
        if (raceCursor) {
          raceCursor = false;
          return { ok: false, conflict: `version:${cursorKey}` };
        }
        for (const [key, version] of Object.entries(batch.expect ?? {})) {
          if ((state.get(key)?.version ?? 0) !== version) return { ok: false, conflict: `version:${key}` };
        }
        for (const [key, value] of Object.entries(batch.put)) state.set(key, { version: 100 + commits.length, value });
        return { ok: true };
      },
      scan: async function* () {
        // never used with a tail
      },
      close: async () => undefined,
    };
    const records: JournalRecord[] = [];
    const push = (holdId: string, seq: number): void => {
      records.push({ v: 0, kind: 'event', seq, event: buildHoldEvent({ eventId: `evt_${seq}`, type: 'hold.created', holdId, kind: 'call', status: 'pending', approverRole: 'finance', at: 1 }) } as unknown as JournalRecord);
      holds.set(holdKeyOf(ring, holdId), { kind: 'call', tool: 't', approverRole: 'finance', tenant: 'corp/t1' });
    };
    push('hold_a', 1);
    const tail = { catchUp: async () => undefined, untilOnDisk: async () => true, readAfter: async (after: number) => records.filter((r) => (r as { seq: number }).seq > after) };
    // The fence this copy holds names version 5; the record was restated under 6. A report renews it, as the duty does.
    let fence: Readonly<Record<string, number>> = { [fenceKey]: 5 };
    const reports: Readonly<Record<string, number>>[] = [];
    const d = createHoldEventDelivery(
      store,
      [{ name: 'fin', scope: { tenant: 'corp/t1', roles: ['finance'] }, deliver: async ({ events }) => ({ ackedThroughSeq: events.at(-1)?.seq ?? 0 }) }],
      {
        contentKey: () => ring,
        now: () => 2,
        tail,
        pollIntervalMs: 60_000,
        fence: () => fence,
        fenceRefused: (refused) => {
          reports.push(refused);
          fence = { [fenceKey]: state.get(fenceKey)!.version };
        },
      },
    );
    cleanups.push(() => d.stop());
    await d.start();
    await vi.waitFor(() => expect(state.get(cursorKey)?.value).toEqual({ v: 1, seq: 1 }));
    expect(commits.map((c) => c.expect)).toEqual([
      { [fenceKey]: 5, [cursorKey]: 0 },
      { [fenceKey]: 6, [cursorKey]: 0 },
    ]);
    expect([reports, d.status().cursorFailures]).toEqual([[{ [fenceKey]: 5 }], 0]);
    // A refusal on the position's own key is a race for the position, not the fence's: retried, not reported.
    raceCursor = true;
    push('hold_b', 2);
    await d.poll();
    await vi.waitFor(() => expect(state.get(cursorKey)?.value).toEqual({ v: 1, seq: 2 }));
    expect([reports.length, d.status().cursorFailures]).toEqual([1, 0]);
  });
});

// ─── The evidence drain as a duty ────────────────────────────────────────────

function evidence(evidenceSeq: number): EvidenceRecord {
  return { v: 0, phase: 'gap', cause: 'unrecorded', gapCount: 1, seq: evidenceSeq * 2, evidenceSeq, ts: 1, decisionId: `gap_${evidenceSeq}`, policyHash: POLICY, prev: POLICY, evidencePrev: POLICY, hash: POLICY } as unknown as EvidenceRecord;
}

describe('the evidence drain as a duty (19-09 carry)', () => {
  it('on standby a copy measures and adopts the stored position; holding the duty it sends under its fence; without the lock a file sink waits; losing the duty aborts the write', async () => {
    const records: JournalRecord[] = [1, 2, 3].map((e) => ({ v: 0, kind: 'evidence', record: evidence(e) }) as unknown as JournalRecord);
    const state = new Map<string, Versioned<unknown>>();
    const commits: CommitBatch[] = [];
    const store: Omit<DrainStore, 'headSeq'> & { headSeq: number; catchUps: number } = {
      catchUps: 0,
      headSeq: 6,
      readAfter: async (seq) => records.filter((r) => (r as unknown as { record: EvidenceRecord }).record.seq > seq),
      get: async <T>(key: string) => state.get(key) as Versioned<T> | undefined,
      commit: async (batch) => {
        commits.push(batch);
        for (const [k, v] of Object.entries(batch.put)) state.set(k, { version: commits.length, value: v });
        return { ok: true };
      },
      async catchUp() {
        store.catchUps += 1;
        // The first poll's catch-up fails (a failed journal): the poll goes on.
        if (store.catchUps === 1) throw new Error('journal failed');
      },
    };
    const writes: number[][] = [];
    let hang: ((v: { ackedThroughSeq: number }) => void) | undefined;
    const sink: EvidenceSink = {
      name: 'test',
      destination: 'test:name-2083',
      write: async (batch, signal) => {
        writes.push(batch.map((r) => r.evidenceSeq));
        if (hang !== undefined || signal.aborted) return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
        return { ackedThroughSeq: batch.at(-1)!.evidenceSeq };
      },
      close: async () => undefined,
    };
    const buffer = new EvidenceBuffer({ limitBytes: 1 << 30, log: () => undefined });
    await buffer.start({ freeBytes: async () => 2 ** 40, ackedEvidenceSeq: 0 });
    const duty = { held: false, lockHeld: false, fence: (): Readonly<Record<string, number>> | null => (duty.held ? { 'mcpack/duty/drain': 7 } : null) };
    const opened: number[] = [];
    const drain = createEvidenceDrain({
      store,
      sink,
      buffer,
      sinkTimeoutMs: 10_000,
      gateNow: () => 1,
      delayMs: 1,
      pollMs: 5,
      sendIntervalMs: 0,
      backoffMs: { min: 1, max: 2 },
      duty,
      writeNeedsLock: true,
      beforeSending: async () => void opened.push(1),
    });
    cleanups.push(() => drain.stop());
    await drain.start();
    // Standby: everything measured, nothing sent; the poll catches up.
    expect(buffer.headEvidenceSeq).toBe(3);
    await vi.waitFor(() => expect(store.catchUps).toBeGreaterThan(0));
    expect(writes).toEqual([]);
    // Another copy's drain recorded evidence 1 acknowledged: this copy's buffer follows.
    state.set(SINK_POSITION_KEY, { version: 50, value: { v: 0, evidenceSeq: 1, seq: 2 } });
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(1));
    // Holding the duty without its lock (a takeover): a file sink still waits.
    duty.held = true;
    await drain.dutyStarted();
    await ticks(10);
    expect(writes).toEqual([]);
    // With the lock: the files are read again, then evidence 2 and 3 are sent under the fence.
    duty.lockHeld = true;
    drain.notify();
    await vi.waitFor(() => expect(writes).toEqual([[2, 3]]));
    expect(opened).toEqual([1]);
    await vi.waitFor(() => expect(commits.at(-1)?.expect).toEqual({ 'mcpack/duty/drain': 7, [SINK_POSITION_KEY]: 50 }));
    expect(buffer.ackedEvidenceSeq).toBe(3);
    // A write in flight when the duty moves is aborted; nothing is recorded.
    records.push({ v: 0, kind: 'evidence', record: evidence(4) } as unknown as JournalRecord);
    store.headSeq = 8;
    hang = () => undefined;
    drain.notify();
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    const before = commits.length;
    duty.held = false;
    await drain.dutyStopped();
    expect(commits).toHaveLength(before);
    // A fence that is gone records nothing either.
    hang = undefined;
    duty.held = true;
    const fence = duty.fence;
    duty.fence = () => null;
    await drain.dutyStarted();
    await vi.waitFor(() => expect(writes.length).toBeGreaterThan(2));
    expect(commits).toHaveLength(before);
    duty.fence = fence;
    await drain.stop();
    await drain.dutyStarted();
  });

  it('carry 27: a position commit refused on the duty\'s fence key is reported to the duty, and the next attempt goes through with the renewed fence; a late landing adopted under a stale fence is reported too', async () => {
    const key = dutyKey('drain');
    const records: JournalRecord[] = [1, 2].map((e) => ({ v: 0, kind: 'evidence', record: evidence(e) }) as unknown as JournalRecord);
    const state = new Map<string, Versioned<unknown>>([[key, { version: 6, value: { v: 0, epoch: 1, writer: 2, at: 1 } }]]);
    const commits: CommitBatch[] = [];
    const store: Omit<DrainStore, 'headSeq'> & { headSeq: number } = {
      headSeq: 4,
      readAfter: async (seq) => records.filter((r) => (r as unknown as { record: EvidenceRecord }).record.seq > seq),
      get: async <T>(k: string) => state.get(k) as Versioned<T> | undefined,
      commit: async (batch) => {
        commits.push(batch);
        for (const [k, v] of Object.entries(batch.expect ?? {})) if ((state.get(k)?.version ?? 0) !== v) return { ok: false, conflict: `version:${k}` };
        for (const [k, v] of Object.entries(batch.put)) state.set(k, { version: 100 + commits.length, value: v });
        return { ok: true };
      },
      catchUp: async () => undefined,
    };
    const sink: EvidenceSink = { name: 'test', destination: 'test:name-2171', write: async (batch) => ({ ackedThroughSeq: batch.at(-1)!.evidenceSeq }), close: async () => undefined };
    const buffer = new EvidenceBuffer({ limitBytes: 1 << 30, log: () => undefined });
    await buffer.start({ freeBytes: async () => 2 ** 40, ackedEvidenceSeq: 0 });
    // The fence names version 5; the record was restated under 6 (another copy's compaction). A report renews it.
    const reports: Readonly<Record<string, number>>[] = [];
    let version = 5;
    const duty = {
      held: true,
      lockHeld: true,
      fence: (): Readonly<Record<string, number>> | null => ({ [key]: version }),
      fenceRefused: (refused: Readonly<Record<string, number>>) => {
        reports.push(refused);
        version = state.get(key)!.version;
      },
    };
    const drain = createEvidenceDrain({ store, sink, buffer, sinkTimeoutMs: 10_000, gateNow: () => 1, delayMs: 1, pollMs: 5, sendIntervalMs: 0, backoffMs: { min: 1, max: 2 }, duty });
    cleanups.push(() => drain.stop());
    await drain.start();
    await drain.dutyStarted();
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(2));
    expect(commits.map((c) => c.expect)).toEqual([
      { [key]: 5, [SINK_POSITION_KEY]: 0 },
      { [key]: 6, [SINK_POSITION_KEY]: 0 },
    ]);
    expect(reports).toEqual([{ [key]: 5 }]);
    // Another restatement, then evidence 3 whose position another copy already recorded: adopting it reads the fence,
    // finds it stale and reports it; the adoption waits for the renewed fence.
    state.set(key, { version: 7, value: state.get(key)!.value });
    state.set(SINK_POSITION_KEY, { version: 200, value: { v: 0, evidenceSeq: 3, seq: 6 } });
    records.push({ v: 0, kind: 'evidence', record: evidence(3) } as unknown as JournalRecord);
    store.headSeq = 6;
    drain.notify();
    await vi.waitFor(() => expect(buffer.ackedEvidenceSeq).toBe(3));
    expect(reports).toEqual([{ [key]: 5 }, { [key]: 6 }]);
    expect(commits).toHaveLength(2);
  });
});

// ─── The listener as a duty ──────────────────────────────────────────────────

const ENV = (dir: string): ListenerEnvironment => ({ platform: 'linux', uid: process.getuid!(), tmpdir: dir });

const QUEUE: ApprovalQueue = {
  list: async () => ({ holds: [] }),
  get: async () => undefined,
  decide: async () => ({ ok: false, reason: 'not_found' }),
  deadLetters: async () => ({ items: [] }),
  deadLetter: async () => undefined,
  act: async () => ({ ok: false, reason: 'not_found' }),
};

/** A host that holds the duty when `held` says so, and calls the work's hooks on demand. */
function fakeHost(): ApproverDutyHost & { work?: DutyWork; held: boolean; socket?: string; unregistered: number; handle: Parameters<DutyWork['start']>[0] } {
  const host = {
    held: false,
    unregistered: 0,
    work: undefined as DutyWork | undefined,
    socket: undefined as string | undefined,
    handle: undefined as unknown as Parameters<DutyWork['start']>[0],
    register(work: DutyWork, socket: string | undefined) {
      host.work = work;
      host.socket = socket;
      host.handle = Object.freeze({
        name: 'listener' as const,
        get held() {
          return host.held;
        },
        get lockHeld() {
          return host.held;
        },
        epoch: 1,
        takeovers: 0,
        fenceRefusals: 0,
        fence: () => null,
        fenceRefused: () => undefined,
      });
      return host.handle;
    },
    async unregister() {
      host.unregistered += 1;
      if (host.held) {
        host.held = false;
        await host.work?.stop('stopped');
      }
    },
  };
  return host;
}

describe('the approver listener as a duty (D-19-22; §6.4)', () => {
  it('the default socket follows §6.4: in the journal directory when it fits, else per deployment under the OS temp directory', () => {
    expect(journalSocketPath('/var/lib/mcpack/payments')).toBe('/var/lib/mcpack/payments/approver/approver.sock');
    const long = `/${'d'.repeat(90)}`;
    expect(journalSocketPath(long)).toBeUndefined();
    expect(journalApproverSocketPath(long, 'payments', { uid: 1000, tmpdir: '/tmp' })).toBe('/tmp/mcpack-1000/payments.sock');
    expect(journalApproverSocketPath('/j', 'payments', { uid: undefined, tmpdir: '/tmp' })).toBe('/j/approver/approver.sock');
    expect(journalApproverSocketPath(long, 'p', { uid: undefined, tmpdir: '/tmp' })).toBe('/tmp/mcpack-user/p.sock');
  });

  it('a health request tells a live listener (any answer), a leftover (refused) and a paused one (silent)', async () => {
    const root = await tempRoot();
    const path = join(root, 'a.sock');
    expect(await probeApproverSocket(path, 500)).toBe('refused');
    const http = createHttpServer((_req, res) => res.end('x'));
    await new Promise<void>((resolve) => http.listen(path, resolve));
    expect(await probeApproverSocket(path, 500)).toBe('alive');
    http.close();
    const silentPath = join(root, 's.sock');
    const sockets: import('node:net').Socket[] = [];
    const silent: NetServer = createNetServer((s) => void sockets.push(s));
    await new Promise<void>((resolve) => silent.listen(silentPath, resolve));
    expect(await probeApproverSocket(silentPath, 100)).toBe('silent');
    for (const s of sockets) s.destroy();
    silent.close();
    // Any other connection error counts as silent: a path that is a directory.
    mkdirSync(join(root, 'dir.sock'));
    expect(await probeApproverSocket(join(root, 'dir.sock'), 500)).not.toBe('alive');
  });

  it('standby until the duty is held; then it binds by renaming into place, replaces a leftover, waits behind a live socket, binds again when its file is replaced, and gives the path back on stop', async () => {
    const root = await tempRoot('mcpack-dul-');
    const dir = join(root, 'approver');
    const path = join(dir, 'approver.sock');
    const host = fakeHost();
    const logs: string[] = [];
    const listener = await startApproverListenerDuty({ queue: QUEUE, authenticate: () => Promise.reject(new Error('no')), defaultSocketPath: path }, host, ENV(root), { healthTimeoutMs: 200, log: (l) => void logs.push(l) });
    expect(host.socket).toBe(path);
    expect(listener.active).toBe(false);
    expect(listener.address).toEqual({ socketPath: path });
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    // A leftover socket file (a dead process's): replaced.
    const old = createNetServer();
    await new Promise<void>((resolve) => old.listen(join(dir, 'tmp.sock'), resolve));
    renameSync(join(dir, 'tmp.sock'), path);
    await new Promise((resolve) => old.close(resolve));
    host.held = true;
    await host.work!.start(host.handle);
    expect(listener.active).toBe(true);
    expect(await probeApproverSocket(path, 500)).toBe('alive');
    // Its file replaced by someone else's (another holder's rename): it binds again at the next beat.
    unlinkSync(path);
    await host.work!.beat!(host.handle);
    expect(listener.active).toBe(true);
    expect(await probeApproverSocket(path, 500)).toBe('alive');
    // Stop: the path is removed only while it is still this listener's.
    await host.work!.stop('lost');
    expect(listener.active).toBe(false);
    expect(existsSync(path)).toBe(false);
    // A live socket of another process at the path: it waits.
    const live = createHttpServer((_req, res) => res.end('x'));
    await new Promise<void>((resolve) => live.listen(path, resolve));
    await host.work!.start(host.handle);
    expect(listener.active).toBe(false);
    live.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Something other than a socket at the path: left as it is, logged once.
    writeFileSync(path, 'not a socket');
    await host.work!.beat!(host.handle);
    await host.work!.beat!(host.handle);
    expect(logs.filter((l) => l.includes('something other than a socket'))).toHaveLength(1);
    expect(listener.active).toBe(false);
    unlinkSync(path);
    await host.work!.beat!(host.handle);
    expect(listener.active).toBe(true);
    // Its file replaced by another copy's live socket while it served: it closes its own and waits.
    const theirs = createHttpServer((_req, res) => res.end('x'));
    await new Promise<void>((resolve) => theirs.listen(join(dir, 'theirs.sock'), resolve));
    renameSync(join(dir, 'theirs.sock'), path);
    await host.work!.beat!(host.handle);
    expect(listener.active).toBe(false);
    await host.work!.stop('lost');
    expect(existsSync(path)).toBe(true);
    theirs.close();
    // A duty lost before the bind finishes gives the socket straight back.
    unlinkSync(path);
    host.held = true;
    const started = host.work!.start(host.handle);
    host.held = false;
    await started;
    expect(listener.active).toBe(false);
    // close() gives the duty up through the host.
    host.held = true;
    await host.work!.start(host.handle);
    await listener.close();
    await listener.close();
    expect(host.unregistered).toBe(1);
    expect(listener.active).toBe(false);
  });

  it('a path that can\'t be checked, a directory it can\'t listen in, and no duty: logged (to stderr without a log option) and retried', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const root = await tempRoot('mcpack-dul-');
    const dir = join(root, 'approver');
    const host = fakeHost();
    const listener = await startApproverListenerDuty({ queue: QUEUE, authenticate: () => Promise.reject(new Error('no')), defaultSocketPath: join(dir, 'a.sock') }, host, ENV(root));
    // Not held: a beat binds nothing.
    await host.work!.beat!(host.handle);
    expect(listener.active).toBe(false);
    host.held = true;
    const { chmodSync } = await import('node:fs');
    // The path can't be checked (no search permission on its directory).
    chmodSync(dir, 0o000);
    try {
      await host.work!.start(host.handle);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('could not be checked'));
    expect(listener.active).toBe(false);
    // The directory can be searched but not written: listening fails, logged.
    chmodSync(dir, 0o500);
    try {
      await host.work!.beat!(host.handle);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('could not listen'));
    expect(listener.active).toBe(false);
    await host.work!.beat!(host.handle);
    expect(listener.active).toBe(true);
    await listener.close();
  });

  it('a socket path whose directory is unusable, or an unwritable path, is refused or logged; loopback TCP binds while held', async () => {
    const root = await tempRoot('mcpack-dul-');
    const host = fakeHost();
    const logs: string[] = [];
    // Refused at once: the directory is group-readable.
    mkdirSync(join(root, 'open'), { mode: 0o755 });
    await expect(startApproverListenerDuty({ queue: QUEUE, authenticate: () => Promise.reject(new Error('no')), defaultSocketPath: join(root, 'open', 'a.sock') }, host, ENV(root))).rejects.toThrow('mode 755');
    // A path the listener can't check (its parent is a file): logged.
    writeFileSync(join(root, 'file'), '');
    mkdirSync(join(root, 'ok'), { mode: 0o700 });
    const bad = await startApproverListenerDuty({ queue: QUEUE, authenticate: () => Promise.reject(new Error('no')), defaultSocketPath: join(root, 'ok', 'a.sock') }, host, ENV(root), { log: (l) => void logs.push(l) });
    host.held = true;
    linkSync(join(root, 'file'), join(root, 'ok', 'a.sock'));
    await host.work!.start(host.handle);
    expect(bad.active).toBe(false);
    unlinkSync(join(root, 'ok', 'a.sock'));
    // TCP on loopback: bound while held, its address the bound port.
    const tcpHost = fakeHost();
    const tcp = await startApproverListenerDuty({ queue: QUEUE, authenticate: () => Promise.reject(new Error('no')), options: { tcp: { port: 0 } } }, tcpHost, ENV(root));
    expect(tcp.address).toEqual({ host: '127.0.0.1', port: 0 });
    tcpHost.held = true;
    await tcpHost.work!.start(tcpHost.handle);
    expect(tcp.active).toBe(true);
    const port = (tcp.address as { port: number }).port;
    expect(port).toBeGreaterThan(0);
    // A second one on the same port can't bind: logged, retried at the next beat.
    const clashHost = fakeHost();
    const clashLogs: string[] = [];
    const clash = await startApproverListenerDuty({ queue: QUEUE, authenticate: () => Promise.reject(new Error('no')), options: { tcp: { port } } }, clashHost, ENV(root), { log: (l) => void clashLogs.push(l) });
    clashHost.held = true;
    await clashHost.work!.start(clashHost.handle);
    expect(clash.active).toBe(false);
    expect(clashLogs.join('\n')).toContain('could not listen');
    await tcpHost.work!.stop('stopped');
    await clashHost.work!.beat!(clashHost.handle);
    expect(clash.active).toBe(true);
    await clashHost.work!.stop('stopped');
    // The single-copy listener reports active until it closes.
    const single = await startApproverListener({ queue: QUEUE, authenticate: () => Promise.reject(new Error('no')), options: { tcp: { port: 0 } } }, ENV(root));
    expect(single.active).toBe(true);
    await single.close();
    expect(single.active).toBe(false);
  });
});

// ─── The checkpoint fence ────────────────────────────────────────────────────

describe('checkpoints go with the drain duty (19-13 carry)', () => {
  it('appends only while the drain duty is held, and for a local store only with its lock; appends in flight are tracked until they settle', async () => {
    const appended: number[] = [];
    let fail = false;
    const store = (location: 'local' | 'remote') => ({
      location,
      destination: 'test:duties-store',
      latest: async () => null,
      append: async (cp: { seq: number }) => {
        if (fail) throw new Error('disk');
        appended.push(cp.seq);
        return { ok: true as const };
      },
    });
    const duty = { held: false, lockHeld: false };
    const slot = {
      drainDuty: {
        name: 'drain' as const,
        epoch: 1,
        takeovers: 0,
        fenceRefusals: 0,
        fence: () => null,
        fenceRefused: () => undefined,
        get held() {
          return duty.held;
        },
        get lockHeld() {
          return duty.lockHeld;
        },
      },
    };
    const signal = new AbortController().signal;
    const cp = (seq: number) => ({ seq }) as never;
    const local = fencedCheckpoints(store('local'), slot);
    const remote = fencedCheckpoints(store('remote'), slot);
    expect(local.location).toBe('local');
    expect(await local.latest(signal)).toBeNull();
    await expect(local.append(cp(1), signal)).rejects.toThrow("doesn't hold the drain duty");
    // Taken over from a paused holder: the duty, not yet its lock. A remote store may append; a local one waits.
    duty.held = true;
    await expect(local.append(cp(2), signal)).rejects.toThrow('its lock');
    expect(await remote.append(cp(3), signal)).toEqual({ ok: true });
    duty.lockHeld = true;
    expect(await local.append(cp(4), signal)).toEqual({ ok: true });
    expect(appended).toEqual([3, 4]);
    // A failing append is tracked like any other until it settles, then forgotten.
    await ticks();
    expect((slot as { checkpointAppends?: Set<Promise<unknown>> }).checkpointAppends?.size).toBe(0);
    fail = true;
    const failing = local.append(cp(5), signal);
    expect((slot as { checkpointAppends?: Set<Promise<unknown>> }).checkpointAppends?.size).toBe(1);
    await expect(failing).rejects.toThrow('disk');
    await ticks();
    expect((slot as { checkpointAppends?: Set<Promise<unknown>> }).checkpointAppends?.size).toBe(0);
  });

  it('carry 27: a remote append refused because the fence read fresh is no longer current reports the refusal to the duty; a null fence reports nothing', async () => {
    const key = dutyKey('drain');
    const reports: Readonly<Record<string, number>>[] = [];
    let fence: Readonly<Record<string, number>> | null = { [key]: 5 };
    const duty = {
      name: 'drain' as const,
      held: true,
      lockHeld: true,
      epoch: 1,
      takeovers: 0,
      fenceRefusals: 0,
      fence: () => fence,
      fenceRefused: (refused: Readonly<Record<string, number>>) => void reports.push(refused),
    };
    // The record was restated (another copy's compaction): version 6 now.
    const journal = { get: async () => ({ version: 6, value: { v: 0, epoch: 1, writer: 2, at: 1 } }) };
    const appended: number[] = [];
    const remote = { location: 'remote' as const, destination: 'test:duties-remote', latest: async () => null, append: async (cp: { seq: number }) => (appended.push(cp.seq), { ok: true as const }) };
    const fenced = fencedCheckpoints(remote, { drainDuty: duty, store: journal } as unknown as Parameters<typeof fencedCheckpoints>[1]);
    const signal = new AbortController().signal;
    await expect(fenced.append({ seq: 1 } as never, signal)).rejects.toThrow('the drain duty has moved to another copy');
    expect(reports).toEqual([{ [key]: 5 }]);
    // Renewed (as the duty does on the report): the next append goes through.
    fence = { [key]: 6 };
    expect(await fenced.append({ seq: 2 } as never, signal)).toEqual({ ok: true });
    fence = null;
    await expect(fenced.append({ seq: 3 } as never, signal)).rejects.toThrow('moved to another copy');
    expect([reports.length, appended]).toEqual([1, [2]]);
  });
});

// ─── mcpack-approve --journal ────────────────────────────────────────────────

describe('mcpack-approve --journal (§6.4)', () => {
  it('finds the socket in the journal directory, or the one the listener duty recorded when that path is too long; refuses when none is recorded; one of --journal, --socket and --url', async () => {
    expect(await journalSocketFor('/var/lib/mcpack/p')).toBe('/var/lib/mcpack/p/approver/approver.sock');
    const root = await tempRoot();
    const long = join(root, 'l'.repeat(50), 'm'.repeat(40));
    mkdirSync(long, { recursive: true });
    // No journal yet: nothing recorded.
    expect(await journalSocketFor(long)).toBeUndefined();
    const dir = await prepareJournalDir(join(long, 'journal'), { fileOps: createFileOps() });
    const j = await fileStore(dir);
    expect(await journalSocketFor(dir)).toBeUndefined();
    await j.store.commit({ put: { [dutyKey('listener')]: { v: 0, epoch: 1, writer: 0, at: 1, socket: '/tmp/mcpack-1/p.sock' } } });
    await j.store.commit({ put: { [dutyKey('drain')]: { v: 0, epoch: 1, writer: 0, at: 1 } } });
    expect(await journalSocketFor(dir)).toBe('/tmp/mcpack-1/p.sock');
    const out = { stdout: '', stderr: '' };
    const io = { stdout: { write: (t: string) => (out.stdout += t) }, stderr: { write: (t: string) => (out.stderr += t) }, env: { platform: 'linux' as const, uid: process.getuid!(), tmpdir: root } };
    expect(await runApproveCli(['list', '--journal', dir, '--socket', '/x.sock', '--token-file', '/t'], io)).toBe(2);
    expect(out.stderr).toBe('mcpack-approve: give --journal, --socket or --url, not more than one (see mcpack-approve --help)\n');
    out.stderr = '';
    const empty = await prepareJournalDir(join(long, 'journal2'), { fileOps: createFileOps() });
    expect(await runApproveCli(['list', '--journal', empty, '--token-file', '/t'], io)).toBe(1);
    expect(out.stderr).toContain('no approver listener has run on this journal yet');
  });
});

// ─── Served copies ───────────────────────────────────────────────────────────

const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    ping: { needsPlan: false },
    gated: { needsPlan: false, effect: 'gate', hold: { when: [{ id: 'gated.big', arg: '/big', op: 'eq', value: true }], approverRole: 'approver' } },
  },
  planApproverRole: 'approver',
  planCaps: { '*': { tools: {}, maxExpiresInSeconds: 86_400 } },
} as Rulebook;

interface ServedCopies {
  readonly root: string;
  readonly journalDir: string;
  /** Hold events each copy's subscriber was handed, with the copy's number. */
  readonly delivered: { readonly copy: number; readonly holdId: string; readonly type: string }[];
  start(generation?: number, io?: JournalIo, evidenceIo?: EvidenceIo): Promise<Assembled>;
}

/**
 * A `ping` that has to run. The tests that use it set `journal.durableWaitTimeoutMs` to its 100 ms minimum to keep a
 * bound short, and a stall of a loaded runner longer than that in the call's own commit refuses it
 * (`journal.durable_timeout`, correctly: the call isn't run). So the call is made again, for a bounded wait, until it
 * runs; a call refused for any lasting reason still fails here.
 */
async function pingUntilItRuns(copy: Assembled, signal: AbortSignal): Promise<void> {
  await vi.waitFor(async () => expect(textOf(await copy.gate.callTool(copy.stdioPrincipal, 'ping', {}, signal))).toBe('pong'), { timeout: 10_000, interval: 20 });
}

/**
 * Retries a copy's duties until it holds the drain. A test that sets `journal.durableWaitTimeoutMs` to its 100 ms
 * minimum can't take the claim at start for granted: a stall longer than that in the claim's own commit leaves the copy
 * without its duties (correctly: it releases the locks), and with `timers: false` no retry comes. A deployment's comes
 * within 5 s; here the test makes it. Without the drain duty the copy sends no evidence and appends no checkpoint.
 */
async function tickUntilItDrains(copy: Assembled): Promise<void> {
  await vi.waitFor(
    async () => {
      await copy.journal!.duties()!.tick();
      expect(copy.handle.metrics().duties!.drain.held).toBe(true);
    },
    { timeout: 10_000, interval: 20 },
  );
}

/** A disk whose first `fsync` of a drain duty's claim doesn't return until `release`; every other call is the real one. */
function stalledClaimFs(): { readonly raw: RawFs; readonly stalled: () => boolean; readonly release: () => void } {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let state: 'waiting' | 'written' | 'stalled' = 'waiting';
  const raw: RawFs = {
    ...nodeRawFs,
    write: (fd, buffer, offset, length, position) => {
      if (state === 'waiting' && Buffer.from(buffer.buffer, buffer.byteOffset + offset, length).includes(dutyKey('drain'))) state = 'written';
      return nodeRawFs.write(fd, buffer, offset, length, position);
    },
    fsync: async (fd) => {
      if (state === 'written') {
        state = 'stalled';
        await released;
      }
      return nodeRawFs.fsync(fd);
    },
  };
  return { raw, stalled: () => state === 'stalled', release };
}

/** A copy's log lines, each with the time it was logged on the steady clock (the clock a duty's stop bounds its wait on). */
interface TimedLog {
  readonly lines: string[];
  readonly log: (line: string) => void;
  /** When the first line that passes `test` was logged; undefined when none was. */
  at(test: (line: string) => boolean): number | undefined;
}

function timedLog(): TimedLog {
  const lines: string[] = [];
  const times: number[] = [];
  return {
    lines,
    log: (line) => {
      lines.push(line);
      times.push(performance.now());
    },
    at: (test) => {
      const index = lines.findIndex(test);
      return index < 0 ? undefined : times[index];
    },
  };
}

/** Served build-mode copies on one journal, in process: one lock table; duties driven by the test (no timers). */
async function servedCopies(
  options: { readonly holdEvents?: boolean; readonly sink?: EvidenceSink | ((copy: number) => EvidenceSink); readonly evidence?: Partial<EvidenceConfig>; readonly journal?: Partial<JournalConfig> } = {},
): Promise<ServedCopies> {
  const root = await tempRoot('mcpack-dus-');
  const table = lockTable();
  const k = (id: string) => ({ active: { id, key: randomBytes(32) } });
  const keys: DeploymentKeysConfig = { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k('p1') };
  const tools = (): BuildToolDefinition[] => [
    { name: 'ping', description: 'Ping', inputSchema: { type: 'object' }, handler: async () => 'pong' },
    { name: 'gated', description: 'Gated', inputSchema: { type: 'object', properties: { big: { type: 'boolean' }, n: { type: 'integer' } } }, handler: async () => 'ran' },
  ];
  const journalDir = join(root, 'journal');
  const delivered: ServedCopies['delivered'][number][] = [];
  let n = 0;
  return {
    root,
    journalDir,
    delivered,
    async start(generation = 1, io = {}, evidenceIo = {}) {
      n += 1;
      const copy = n;
      const file = join(root, `manifest-${n}.json`);
      writeFileSync(
        file,
        JSON.stringify({
          mcpackManifest: 1,
          deployment: { id: 'du-test', generation },
          evidence: { profile: 'facts' },
          hooks: {},
          rulebook: RULEBOOK,
          tools: tools().map((tool) => manifestToolEntry(tool, 'local')),
        }),
      );
      const config: MCPackConfig = {
        roles: { agent: { tools: '*' }, approver: { tools: '*' } },
        // The stdio caller is the agent; the approver API takes verified approvers only (a separate approver, B-21A-4).
        identity: stdioWithApproverApi('agent'),
        keys,
        manifest: { file, hash: loadManifest(file).hash },
        journal: { dir: journalDir, fsyncProbe: 'off', ...options.journal },
        // B-21A-4: a deployment that enforces has no developer approver; a separate, verified one decides.
        roleMapping: separateApproverMapping('approver'),
        ...(options.sink === undefined && options.evidence === undefined ? {} : { evidence: { ...(options.sink === undefined ? {} : { sink: typeof options.sink === 'function' ? options.sink(copy) : options.sink }), ...options.evidence } }),
        ...(options.holdEvents === true
          ? {
              holdEvents: {
                subscribers: [
                  {
                    name: 'approvers',
                    scope: { tenant: 'local', roles: ['approver'] },
                    deliver: async ({ events }: { readonly events: readonly { readonly holdId: string; readonly type: string; readonly seq: number }[] }) => {
                      for (const e of events) delivered.push({ copy, holdId: e.holdId, type: e.type });
                      return { ackedThroughSeq: events.at(-1)?.seq ?? 0 };
                    },
                  },
                ],
              },
            }
          : {}),
      };
      const built = createBuildBackend(tools());
      const assembled = assembleEnforcing(config, {
        ...built,
        serverInfo: { name: 'du-test', version: '1.0.0' },
        holdSweepMs: 10,
        journalIo: { allowTmpfsForTests: true, locks: table.provider(), exit: () => undefined, duties: { timers: false }, approverHealthTimeoutMs: 200, ...io },
        evidenceIo: { log: () => undefined, ...evidenceIo },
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

describe('served copies with duties', () => {
  it('DU-5: only the sweep duty\'s copy sweeps; the other copy\'s timer does nothing', async () => {
    const s = await servedCopies();
    const a = await s.start();
    const b = await s.start();
    expect(a.handle.metrics().duties?.sweep.held).toBe(true);
    expect(b.handle.metrics().duties?.sweep.held).toBe(false);
    await vi.waitFor(() => expect(a.handle.metrics().holds.sweeps).toBeGreaterThan(3));
    expect(b.handle.metrics().holds.sweeps).toBe(0);
    expect(b.handle.metrics().holds.sweepErrors).toBe(0);
    // A lone copy holds every duty but the listener, which nobody asked for.
    expect(DUTY_NAMES.filter((name) => a.handle.metrics().duties![name].held)).toEqual(['drain', 'sweep', 'compaction']);
    expect(a.handle.metrics().approverListener).toBeNull();
  });

  it('reads that carry authority: they see another copy\'s hold at once; a superseded copy refuses the approver reads, the check-back and search_tools', async () => {
    const s = await servedCopies();
    const a = await s.start(1);
    const b = await s.start(1);
    const signal = new AbortController().signal;
    const held = JSON.parse(textOf(await a.gate.callTool(a.stdioPrincipal, 'gated', { big: true }, signal))) as { hold_id: string };
    // B, which wrote nothing, sees A's hold through the check-back and the approver list.
    expect(textOf(await b.gate.callTool(b.stdioPrincipal, 'gated', { hold_id: held.hold_id }, signal))).toContain('HELD');
    const dev = separateApprover('local');
    expect((await b.handle.approvals.list(dev)).holds.map((h) => h.holdId)).toEqual([held.hold_id]);
    expect(textOf(await b.gate.callTool(b.stdioPrincipal, 'search_tools', { query: 'gated' }, signal))).toContain('gated');
    // Generation 2 starts: A's next reads catch up, see it, and are refused; A gives up its duties.
    await s.start(2);
    await expect(a.handle.approvals.list(dev)).rejects.toThrow(SUPERSEDED_READ);
    await expect(a.handle.approvals.get(dev, held.hold_id)).rejects.toThrow(SUPERSEDED_READ);
    await expect(a.handle.approvals.deadLetters(dev)).rejects.toThrow(SUPERSEDED_READ);
    await expect(a.handle.approvals.deadLetter(dev, held.hold_id)).rejects.toThrow(SUPERSEDED_READ);
    expect(textOf(await a.gate.callTool(a.stdioPrincipal, 'gated', { hold_id: held.hold_id }, signal))).toMatch(/^Refused\. \(decision dec_/);
    const searched = await a.gate.callTool(a.stdioPrincipal, 'search_tools', { query: 'gated' }, signal);
    expect(searched.isError).toBe(true);
    expect(textOf(searched)).toMatch(/^Refused\. \(decision dec_/);
    await vi.waitFor(() => expect(DUTY_NAMES.some((name) => a.handle.metrics().duties![name].held)).toBe(false));
  });

  it('the listener duty in served copies: one listener per copy; one copy active; it closes and the other takes over at its next try', async () => {
    const s = await servedCopies();
    const a = await s.start();
    const b = await s.start();
    const la = await servingSurface(a).createApproverListener();
    await expect(servingSurface(a).createApproverListener()).rejects.toThrow(ONE_APPROVER_LISTENER);
    const lb = await servingSurface(b).createApproverListener();
    expect(la.address).toEqual({ socketPath: join(s.journalDir, 'approver', 'approver.sock') });
    await vi.waitFor(() => expect(la.active).toBe(true));
    expect(lb.active).toBe(false);
    expect(a.handle.metrics().approverListener).toEqual({ active: true });
    expect(b.handle.metrics().approverListener).toEqual({ active: false });
    await la.close();
    // B's next retry (the test drives it: no timers here) takes the freed lock and binds.
    await b.journal!.duties()!.tick();
    await vi.waitFor(() => expect(lb.active).toBe(true));
    // A may listen again (standby now).
    const again = await servingSurface(a).createApproverListener();
    expect(again.active).toBe(false);
    // A refused listener (bad options) leaves the copy free to create one.
    await again.close();
    await expect(servingSurface(a).createApproverListener({ socketPath: 'relative.sock' })).rejects.toThrow('absolute path');
    const third = await servingSurface(a).createApproverListener();
    await third.close();
  });

  it('hold events through the journal: the copy holding the delivery duty delivers holds made in either copy; the other delivers nothing', async () => {
    const s = await servedCopies({ holdEvents: true });
    const a = await s.start();
    const b = await s.start();
    expect(a.handle.metrics().duties?.events.held).toBe(true);
    const signal = new AbortController().signal;
    // Two different calls (the same call again would find the same pending hold).
    const fromB = JSON.parse(textOf(await b.gate.callTool(b.stdioPrincipal, 'gated', { big: true, n: 1 }, signal))) as { hold_id: string };
    const fromA = JSON.parse(textOf(await a.gate.callTool(a.stdioPrincipal, 'gated', { big: true, n: 2 }, signal))) as { hold_id: string };
    expect(fromA.hold_id).not.toBe(fromB.hold_id);
    await vi.waitFor(() => expect(s.delivered.map((e) => e.holdId).sort()).toEqual([fromA.hold_id, fromB.hold_id].sort()), { timeout: 10_000 });
    expect(new Set(s.delivered.map((e) => e.copy))).toEqual(new Set([1]));
    expect(b.handle.metrics().holdEvents?.subscribers[0]?.delivered).toBe(0);
  });

  it('a copy starting while another copy\'s drain acknowledges reads the sink position once: its buffer and its drain agree, and it starts (timing audit)', async () => {
    // A sink that never acknowledges (a write waits until it is aborted): no position is stored until the test says so.
    const sink: EvidenceSink = {
      name: 'never',
      destination: 'test:name-2740',
      write: (_batch, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
      close: async () => undefined,
    };
    const s = await servedCopies({ sink });
    const a = await s.start();
    const signal = new AbortController().signal;
    expect(textOf(await a.gate.callTool(a.stdioPrincipal, 'ping', {}, signal))).toBe('pong');
    const aStore = a.journal!.store()!;
    const evidence = (await aStore.readAfter(0, { limit: 100_000 })).flatMap((r) => (r.kind === 'evidence' ? [r.record] : []));
    // A acknowledges all but the last record: one record follows the position, as when T-M5's start failed.
    expect(evidence.length).toBeGreaterThanOrEqual(2);
    const acked = evidence.at(-2)!;
    expect(await aStore.get(SINK_POSITION_KEY)).toBeUndefined();
    // B starts. Between its read of the (missing) position and its drain's start, A's drain acknowledges: B's buffer
    // must not be told one position and its drain another. The free-space reading is that moment: the buffer asks
    // for it once it holds the position it was given, before the drain starts.
    let landed = false;
    const freeBytes = async (): Promise<number> => {
      if (!landed) {
        landed = true;
        const done = await aStore.commit({ expect: { [SINK_POSITION_KEY]: 0 }, put: { [SINK_POSITION_KEY]: { v: 0, evidenceSeq: acked.evidenceSeq, seq: acked.seq } } });
        expect(done).toEqual({ ok: true });
      }
      return 2 ** 40;
    };
    const b = await s.start(1, {}, { freeBytes });
    expect(landed).toBe(true);
    // B measured from the position it read (none), so it knows every record; it adopts A's acknowledgement as a standby copy does.
    expect(b.handle.metrics().evidence!.headEvidenceSeq).toBeGreaterThanOrEqual(acked.evidenceSeq);
    await vi.waitFor(() => expect(b.handle.metrics().evidence!.ackedThroughEvidenceSeq).toBe(acked.evidenceSeq), { timeout: 5_000 });
    expect(textOf(await b.gate.callTool(b.stdioPrincipal, 'ping', {}, signal))).toBe('pong');
  });

  it('carry 27: the sweep duty passes a refusal the gate\'s sweep reports on to the duty it holds; before it holds one, nothing', async () => {
    const reports: Readonly<Record<string, number>>[] = [];
    const fence = { [dutyKey('sweep')]: 4 };
    const handle = { fence: () => fence, fenceRefused: (refused: Readonly<Record<string, number>>) => void reports.push(refused) } as unknown as DutyHandle;
    const sweep = createSweepDuty(async () => undefined, 1_000);
    sweep.fenceRefused(fence);
    expect(reports).toEqual([]);
    await sweep.work.start(handle);
    sweep.fenceRefused(fence);
    expect(reports).toEqual([fence]);
  });

  it('carry 27: duties split across two served copies; one compacts; the other\'s drain, sweep and hold-event delivery report their refused commits and go on at once, with no beat or retry (timers off); one warning per duty', async () => {
    const sink: EvidenceSink = { name: 'plain', destination: 'test:name-2788', write: async (batch) => ({ ackedThroughSeq: batch.at(-1)!.evidenceSeq }), close: async () => undefined };
    const s = await servedCopies({ holdEvents: true, sink });
    const a = await s.start();
    const logs: string[] = [];
    const b = await s.start(1, {}, { log: (line) => void logs.push(line), drainBackoffMs: { min: 5, max: 20 } });
    // A holds every duty; it hands the drain, the sweep and delivery to B and keeps compaction.
    for (const name of ['drain', 'sweep', 'events'] as const) await a.journal!.duties()!.unregister(name);
    await b.journal!.duties()!.tick();
    const held = (c: Assembled): DutyName[] => DUTY_NAMES.filter((name) => c.handle.metrics().duties![name].held);
    expect([held(a), held(b)]).toEqual([['compaction'], ['events', 'drain', 'sweep']]);
    // A compacts: B, reading the restated journal, finds each of its duty records under a new version.
    const aStore = a.journal!.store()!;
    for (let i = 0; i < 5; i += 1) expect((await aStore.commit({ put: { [`filler/${i}`]: { i } } })).ok).toBe(true);
    await aStore.catchUp();
    const compactionFence = { [dutyKey('compaction')]: (await aStore.get<unknown>(dutyKey('compaction')))!.version };
    expect(await aStore.compact({ eventsFloor: Number.MAX_SAFE_INTEGER, checkpoints: false, anchoredSeq: null, fence: compactionFence })).toMatchObject({ done: true });
    // B makes work for each duty: a held call (an event to deliver), evidence to send, a spent usage window to delete.
    const signal = new AbortController().signal;
    const hold = JSON.parse(textOf(await b.gate.callTool(b.stdioPrincipal, 'gated', { big: true }, signal))) as { hold_id: string };
    expect(textOf(await b.gate.callTool(b.stdioPrincipal, 'ping', {}, signal))).toBe('pong');
    const bStore = b.journal!.store()!;
    expect((await bStore.commit({ expect: { 'usage/spent': 0 }, put: { 'usage/spent': { v: 1, buckets: [], windowSeconds: 60 } } })).ok).toBe(true);
    await vi.waitFor(
      async () => {
        const evidenceMetrics = b.handle.metrics().evidence!;
        expect(evidenceMetrics.ackedThroughEvidenceSeq).toBe(evidenceMetrics.headEvidenceSeq);
        expect(b.gate.holdMetrics().windows).toBe(1);
        expect(s.delivered.map((e) => e.holdId)).toContain(hold.hold_id);
        expect(((await bStore.get<{ seq: number }>(`${CURSOR_PREFIX}approvers`, { fresh: true }))?.value.seq ?? 0) > 0).toBe(true);
      },
      { timeout: 15_000, interval: 20 },
    );
    // Still B's, at the same epochs; each duty's refusal logged once.
    const duties = b.handle.metrics().duties!;
    expect([duties.events, duties.drain, duties.sweep].map((d) => [d.held, d.takeovers])).toEqual([[true, 0], [true, 0], [true, 0]]);
    expect(logs.filter((line) => line.includes('fence went stale')).sort()).toEqual(
      [dutyFenceLine('drain', duties.drain.epoch), dutyFenceLine('events', duties.events.epoch), dutyFenceLine('sweep', duties.sweep.epoch)].sort(),
    );
  }, 30_000);

  it('§9 (20-10): metrics().duties counts each duty\'s refused fences: after another copy\'s compaction, the drain, the sweep, hold-event delivery and compaction each report theirs and go on; the listener makes no fenced commit, so its count stays 0', async () => {
    // A sink whose writes wait while `blocked` (an aborted write rejects): evidence B makes stays unsent across A's compaction.
    const sinkGate = { blocked: false, waiting: [] as (() => void)[] };
    const sink: EvidenceSink = {
      name: 'gated',
      destination: 'test:name-2831',
      write: async (batch, signal) => {
        if (sinkGate.blocked) {
          await new Promise<void>((resolve, reject) => {
            sinkGate.waiting.push(resolve);
            signal.addEventListener('abort', () => reject(new Error('aborted')));
          });
        }
        return { ackedThroughSeq: batch.at(-1)!.evidenceSeq };
      },
      close: async () => undefined,
    };
    const s = await servedCopies({ holdEvents: true, sink });
    const a = await s.start();
    const b = await s.start(1, { compactionTimers: false }, { drainBackoffMs: { min: 5, max: 20 } });
    // A holds every duty; it hands them all to B, which also listens for approvers.
    for (const name of ['drain', 'sweep', 'events', 'compaction'] as const) await a.journal!.duties()!.unregister(name);
    await b.journal!.duties()!.tick();
    const listener = await servingSurface(b).createApproverListener();
    await vi.waitFor(() => expect(listener.active).toBe(true));
    const duties = () => b.handle.metrics().duties!;
    expect(DUTY_NAMES.filter((name) => duties()[name].held)).toEqual([...DUTY_NAMES]);
    // B's next evidence waits for the sink. A's store compacts (A holds no duty: it stands in for a compaction holder),
    // so a kept file waits for the sink, and B reads each of its duty records restated under a new version.
    sinkGate.blocked = true;
    const signal = new AbortController().signal;
    expect(textOf(await b.gate.callTool(b.stdioPrincipal, 'ping', {}, signal))).toBe('pong');
    const aStore = a.journal!.store()!;
    await aStore.catchUp();
    expect(await aStore.compact({ eventsFloor: Number.MAX_SAFE_INTEGER, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true });
    // Work for each duty: a held call (an event to deliver), a spent usage window to delete; then the sink takes writes.
    const hold = JSON.parse(textOf(await b.gate.callTool(b.stdioPrincipal, 'gated', { big: true }, signal))) as { hold_id: string };
    const bStore = b.journal!.store()!;
    expect((await bStore.commit({ expect: { 'usage/spent': 0 }, put: { 'usage/spent': { v: 1, buckets: [], windowSeconds: 60 } } })).ok).toBe(true);
    sinkGate.blocked = false;
    for (const go of sinkGate.waiting.splice(0)) go();
    await vi.waitFor(
      async () => {
        const evidenceMetrics = b.handle.metrics().evidence!;
        expect(evidenceMetrics.ackedThroughEvidenceSeq).toBe(evidenceMetrics.headEvidenceSeq);
        expect(b.gate.holdMetrics().windows).toBe(1);
        expect(s.delivered.map((e) => e.holdId)).toContain(hold.hold_id);
        expect(((await bStore.get<{ seq: number }>(`${CURSOR_PREFIX}approvers`, { fresh: true }))?.value.seq ?? 0) > 0).toBe(true);
      },
      { timeout: 15_000, interval: 20 },
    );
    // Compaction's look settles the kept file under its old fence: refused and reported, the fence renewed; the next
    // look settles it.
    const compaction = b.journal!.compaction()!;
    await compaction.tick();
    await vi.waitFor(() => expect(duties().compaction.fenceRefusals).toBe(1));
    expect(readCompactionRecord((await bStore.get<unknown>(COMPACTION_KEY))!.value)!.kept).not.toBeNull();
    await compaction.tick();
    expect(readCompactionRecord((await bStore.get<unknown>(COMPACTION_KEY))!.value)!.kept).toBeNull();
    // The drain's retries, the sweep's timer and delivery run on their own: one may report the stale fence again before
    // the re-read renews it, and each such refused write counts. At least one each.
    const m = duties();
    for (const name of ['events', 'drain', 'sweep'] as const) expect(m[name].fenceRefusals).toBeGreaterThanOrEqual(1);
    expect(m.compaction.fenceRefusals).toBe(1);
    expect(m.listener).toMatchObject({ held: true, fenceRefusals: 0 });
    expect(DUTY_NAMES.filter((name) => m[name].held)).toEqual([...DUTY_NAMES]);
    expect(DUTY_NAMES.map((name) => m[name].takeovers)).toEqual([0, 0, 0, 0, 0]);
    await listener.close();
  }, 30_000);

  it('a copy that starts while another holds the drain duty leaves the checkpoint store to it; the fenced store refuses an append without the duty', async () => {
    const s = await servedCopies();
    const a = await s.start();
    expect(a.handle.metrics().duties?.drain.held).toBe(true);
    const appended = a.handle.metrics().evidence?.checkpoints ?? 0;
    const b = await s.start();
    // B skipped the startup extend (the drain lock was A's) and appended nothing.
    expect(b.handle.metrics().evidence?.checkpoints).toBe(0);
    expect(appended).toBeGreaterThan(0);
  });
  it("a copy whose claims at start outlast the journal's wait holds no duty and sends nothing; its next retry takes the drain duty, and the evidence waiting is sent and anchored", async () => {
    const sent: number[] = [];
    const anchored: number[] = [];
    let top: Checkpoint | null = null;
    const sink: EvidenceSink = {
      name: 'slow-claim',
      destination: 'test:slow-claim',
      write: async (batch) => {
        sent.push(...batch.map((record) => record.evidenceSeq));
        return { ackedThroughSeq: batch.at(-1)!.evidenceSeq };
      },
      close: async () => undefined,
      checkpoints: {
        location: 'remote',
        destination: 'test:slow-claim',
        latest: async () => top,
        append: async (cp) => {
          top = cp;
          anchored.push(cp.evidenceSeq);
          return { ok: true as const };
        },
      },
    };
    const s = await servedCopies({ sink, evidence: { checkpointIntervalMs: 600_000 }, journal: { durableWaitTimeoutMs: 100 } });
    const disk = stalledClaimFs();
    cleanups.push(() => disk.release());
    const a = await s.start(1, { raw: disk.raw });
    expect(disk.stalled()).toBe(true);
    const duties = () => a.handle.metrics().duties!;
    expect(DUTY_NAMES.filter((name) => duties()[name].held)).toEqual([]);
    disk.release();
    await pingUntilItRuns(a, new AbortController().signal);
    // The first claim landed late, for nobody. The call ran, its evidence waits in the journal; startup's own
    // checkpoint is the only one.
    expect(duties().drain.held).toBe(false);
    expect([sent, anchored]).toEqual([[], [1]]);
    await tickUntilItDrains(a);
    expect(duties().drain.epoch).toBeGreaterThanOrEqual(2);
    const evidence = () => a.handle.metrics().evidence!;
    await vi.waitFor(
      () => {
        expect(evidence().headEvidenceSeq).toBeGreaterThan(1);
        expect(evidence().ackedThroughEvidenceSeq).toBe(evidence().headEvidenceSeq);
        expect(anchored.length).toBe(2);
      },
      { timeout: 10_000 },
    );
    expect(sent).toEqual(sent.map((_, i) => i + 1));
    expect(anchored[1]).toBeGreaterThan(1);
  }, 30_000);

  // 20-RV-10 (review round 2, R2-2): a lost or resigned drain duty waited for ever on a sink write that ignores its
  // abort and never settles, so its slot stayed busy and the copy never claimed the duty again.
  it('R2-2: a copy that lost the drain duty with a sink write that never settles releases the duty after the sink timeout plus the journal\'s bound, logs one line, and claims the duty again', async () => {
    const hangs: (() => void)[] = [];
    let hangNext = false;
    let hung = 0;
    const sink: EvidenceSink = {
      name: 'hangs-once',
      destination: 'test:name-2913',
      write: async (batch) => {
        if (hangNext) {
          hangNext = false;
          hung += 1;
          // Ignores its abort, and settles only when the test lets it.
          await new Promise<void>((resolve) => hangs.push(resolve));
        }
        return { ackedThroughSeq: batch.at(-1)!.evidenceSeq };
      },
      close: async () => undefined,
    };
    cleanups.push(() => hangs.forEach((release) => release()));
    const s = await servedCopies({ sink, evidence: { sinkTimeoutMs: 100 }, journal: { durableWaitTimeoutMs: 100 } });
    const logs = timedLog();
    const quick = { duties: { timers: false, heartbeatMs: 20, livenessMs: 100 } };
    const a = await s.start(1, quick, { log: logs.log, drainBackoffMs: { min: 5, max: 20 } });
    await tickUntilItDrains(a);
    const b = await s.start(1, quick, { drainBackoffMs: { min: 5, max: 20 } });
    const signal = new AbortController().signal;
    hangNext = true;
    await pingUntilItRuns(a, signal);
    await vi.waitFor(() => expect(hung).toBe(1), { timeout: 10_000 });
    // A does not beat: B takes the duty over once its heartbeat has stood still.
    await vi.waitFor(
      async () => {
        await b.journal!.duties()!.beat();
        await b.journal!.duties()!.tick();
        expect(b.handle.metrics().duties!.drain.held).toBe(true);
      },
      { timeout: 10_000, interval: 30 },
    );
    // A learns it lost the duty at this retry, or before it: its drain sends again once the hung write times out, and
    // B's epoch refuses the position's commit (carry 27), which a slow runner can see before the test's tick. Its stop
    // waits for the write for the bound (sink timeout 100 ms + journal wait 100 ms) from the loss, no longer.
    const lost = a.journal!.duties()!.tick();
    const outcome = await Promise.race([lost.then(() => 'released'), new Promise((resolve) => setTimeout(() => resolve('still waiting'), 5_000))]);
    expect(outcome).toBe('released');
    expect(logs.lines.filter((line) => line.includes('lost the drain duty'))).toHaveLength(1);
    const unsettled = "MCPack: an evidence sink write didn't settle within the sink timeout and the journal's wait; this copy released the drain duty all the same.";
    expect(logs.lines.filter((line) => line === unsettled)).toHaveLength(1);
    expect(logs.at((line) => line === unsettled)! - logs.at((line) => line.includes('lost the drain duty'))!).toBeGreaterThanOrEqual(150);
    // B gives the duty up cleanly; A, whose slot is free, claims it again, with the write still hung.
    await b.journal!.duties()!.resign();
    await vi.waitFor(
      async () => {
        await a.journal!.duties()!.beat();
        await a.journal!.duties()!.tick();
        expect(a.handle.metrics().duties!.drain.held).toBe(true);
      },
      { timeout: 10_000, interval: 30 },
    );
  }, 60_000);
  // 20-RV-10 (CTO, item 4): the same bound for a checkpoint append that never settles, on the lost path. The checkpointer's
  // own timeout is `sinkTimeoutMs`, so the wait is that plus the journal's bound.
  it.each(['lost', 'resigned'] as const)('a copy that %s the drain duty with a checkpoint append that never settles releases the duty after the bound, logs the line, and destroy() never closes the sink under the append', async (how) => {
    let closed = 0;
    const hangs: (() => void)[] = [];
    let hangNext = false;
    let hung = 0;
    let top: Checkpoint | null = null;
    const checkpoints: CheckpointStore = {
      location: 'remote',
      destination: 'test:location-2973',
      latest: async () => top,
      append: async (cp) => {
        if (hangNext) {
          hangNext = false;
          hung += 1;
          await new Promise<void>((resolve) => hangs.push(resolve));
        }
        top = cp;
        return { ok: true as const };
      },
    };
    const sink: EvidenceSink = {
      name: 'plain-with-checkpoints',
      destination: 'test:name-2986',
      write: async (batch) => ({ ackedThroughSeq: batch.at(-1)!.evidenceSeq }),
      close: async () => void (closed += 1),
      checkpoints,
    };
    cleanups.push(() => hangs.forEach((release) => release()));
    const s = await servedCopies({ sink, evidence: { sinkTimeoutMs: 100, checkpointIntervalMs: 600_000 }, journal: { durableWaitTimeoutMs: 100 } });
    const logs = timedLog();
    const quick = { duties: { timers: false, heartbeatMs: 20, livenessMs: 100 } };
    const a = await s.start(1, quick, { log: logs.log, drainBackoffMs: { min: 5, max: 20 } });
    await tickUntilItDrains(a);
    const b = how === 'lost' ? await s.start(1, quick, { drainBackoffMs: { min: 5, max: 20 } }) : a;
    const signal = new AbortController().signal;
    hangNext = true;
    await pingUntilItRuns(a, signal);
    await vi.waitFor(() => expect(hung).toBe(1), { timeout: 10_000 });
    if (how === 'lost') {
      await vi.waitFor(
        async () => {
          await b.journal!.duties()!.beat();
          await b.journal!.duties()!.tick();
          expect(b.handle.metrics().duties!.drain.held).toBe(true);
        },
        { timeout: 10_000, interval: 30 },
      );
    }
    // The bound runs from the resignation, or from the loss: A learns it at this retry, or before it, when its drain
    // sends what came after the batch whose ack started the hung append and B's epoch refuses that position's commit
    // (carry 27), which a slow runner can see before the test's tick.
    const t0 = performance.now();
    const lost = how === 'lost' ? a.journal!.duties()!.tick() : a.journal!.duties()!.resign();
    const outcome = await Promise.race([lost.then(() => 'released'), new Promise((resolve) => setTimeout(() => resolve('still waiting'), 5_000))]);
    expect(outcome).toBe('released');
    const unsettled = "MCPack: a checkpoint append didn't settle within the sink timeout and the journal's wait; this copy released the drain duty all the same.";
    expect(logs.lines.filter((line) => line === unsettled)).toHaveLength(1);
    const from = how === 'lost' ? logs.at((line) => line.includes('lost the drain duty')) : t0;
    expect(from).toBeDefined();
    expect(logs.at((line) => line === unsettled)! - from!).toBeGreaterThanOrEqual(150);
    // Step 7 never closes the sink under the append that is still running; the bound cancels the close.
    await a.handle.destroy({ timeoutMs: 0 });
    expect(closed).toBe(0);
  }, 60_000);

  // 22 (#56): the file sink undoes a batch that failed, and tries again when that fails too. A checkpoint line is never cut. Once the
  // copy gave the duty's lock up, what is under those names may be another copy's, acknowledged, on ext4 under the same
  // inode number. The duty stops, and then the sink forgets it.
  describe.each([['a file a record', 1], ['one file', undefined]] as const)('the file sink of a copy that no longer has the drain lock, %s', (_, maxFileBytes) => {
    /**
     * Copies over one sink directory. The first copy's disk fails each flush and cut of the checkpoint file or, with
     * `all`, also those of the directory and of what a batch wrote last; every cut or removal of its sink is noted.
     */
    const copiesWithFailingDisk = async () => {
      const dir = join(await tempRoot(), 'sink');
      const disk = { failing: 'none' as 'none' | 'checkpoints' | 'all', before: [] as readonly string[], held: () => true, touched: [] as { readonly what: string; readonly held: boolean }[] };
      const fault = async (path: string, call: 'sync' | 'cut'): Promise<void> => {
        // With a file a record, the one before is flushed again before the next is started: that works.
        const hit = path.endsWith(CHECKPOINTS_FILE) || (disk.failing === 'all' && (call === 'cut' || maxFileBytes === undefined || !disk.before.includes(path)));
        if (hit && disk.failing !== 'none') throw Object.assign(new Error('EIO'), { code: 'EIO' });
      };
      const touch = (what: string): void => void disk.touched.push({ what: what.replace(`${dir}/`, ''), held: disk.held() });
      const io: FileSinkIo = {
        mkdir: (path, options) => fsp.mkdir(path, options),
        readdir: (path) => fsp.readdir(path),
        rename: (from, to) => fsp.rename(from, to),
        // It works, but not the directory's flush after it, so the batch isn't taken back.
        unlink: (path) => (touch(`remove ${path}`), fsp.unlink(path)),
        open: async (path, flags, mode) => {
          const handle = await fsp.open(path, flags, mode);
          const seam: Record<PropertyKey, unknown> = {
            sync: () => fault(path, 'sync').then(() => handle.sync()),
            truncate: (length: number) => (touch(`cut ${path}`), fault(path, 'cut').then(() => handle.truncate(length))),
          };
          return new Proxy(handle, { get: (target, key) => seam[key] ?? ((value: unknown) => (typeof value === 'function' ? value.bind(target) : value))(Reflect.get(target, key, target)) });
        },
      };
      const size = maxFileBytes === undefined ? {} : { maxFileBytes };
      const sinks = [createFileEvidenceSink({ dir, ...size }, io), createFileEvidenceSink({ dir, ...size }, { mkdir: io.mkdir, readdir: io.readdir, open: (path, flags, mode) => fsp.open(path, flags, mode) })];
      const s = await servedCopies({ sink: (copy) => sinks[copy - 1]!, evidence: { checkpointIntervalMs: 1_000 }, journal: { durableWaitTimeoutMs: 100 } });
      const quick = { duties: { timers: false, heartbeatMs: 20, livenessMs: 100 } };
      const start = () => s.start(1, quick, { drainDelayMs: 1, drainPollMs: 20, drainIntervalMs: 0, drainBackoffMs: { min: 5, max: 20 } });
      const a = await start();
      await tickUntilItDrains(a);
      disk.held = () => a.journal!.duties()!.held('drain');
      const signal = new AbortController().signal;
      /** The sink has every record the journal has, once and in order, and acknowledged it. */
      const complete = (copy: Assembled) => vi.waitFor(async () => {
        const { ackedThroughEvidenceSeq, headEvidenceSeq } = copy.handle.metrics().evidence!;
        expect(ackedThroughEvidenceSeq).toBe(headEvidenceSeq);
        const seqs = (await readFileSinkRecords(dir)).map((record) => (record as EvidenceRecord).evidenceSeq);
        expect(seqs).toEqual(Array.from({ length: headEvidenceSeq }, (_x, i) => i + 1));
      }, { timeout: 10_000 });
      await pingUntilItRuns(a, signal);
      await complete(a);
      /** A batch of the first copy fails, and so does each try to take it back. */
      const fail = async (): Promise<void> => {
        disk.before = readdirSync(dir).map((name) => join(dir, name));
        disk.failing = 'all';
        const { sinkFailures } = a.handle.metrics().evidence!;
        await pingUntilItRuns(a, signal);
        await vi.waitFor(() => expect(a.handle.metrics().evidence!.sinkFailures).toBeGreaterThan(sinkFailures + 2), { timeout: 10_000 });
        expect(disk.touched.length).toBeGreaterThan(0);
      };
      return { disk, start, a, sinks, signal, fail, complete };
    };
    const takes = (copy: Assembled) => vi.waitFor(async () => {
      await copy.journal!.duties()!.beat();
      await copy.journal!.duties()!.tick();
      expect(copy.handle.metrics().duties!.drain.held).toBe(true);
    }, { timeout: 10_000, interval: 30 });

    it('it lost the duty, and has it again: nothing the other copy acknowledged is cut or removed', async () => {
      const { disk, start, a, sinks, signal, fail, complete } = await copiesWithFailingDisk();
      const b = await start();
      // A checkpoint's line first, for it names evidence that was acknowledged.
      disk.failing = 'checkpoints';
      await vi.waitFor(async () => {
        await pingUntilItRuns(a, signal);
        expect(a.handle.metrics().evidence!.checkpointFailures).toBeGreaterThan(0);
      }, { timeout: 10_000, interval: 50 });
      await complete(a);
      await fail();
      await takes(b);
      await a.journal!.duties()!.tick();
      expect(a.handle.metrics().duties!.drain.held).toBe(false);
      disk.failing = 'none';
      disk.touched.length = 0;
      await b.journal!.duties()!.beat();
      await complete(b);
      // The compaction duty may be this copy's still, and reads the latest checkpoint.
      await sinks[0]!.checkpoints!.latest(signal).catch(() => undefined);
      await b.journal!.duties()!.resign();
      await takes(a);
      await pingUntilItRuns(a, signal);
      await complete(a);
      await a.handle.destroy();
      expect(disk.touched).toEqual([]);
    }, 60_000);

    it('it shuts down: the sink closes after the lock is released, and cuts and removes nothing any more', async () => {
      const { disk, start, a, fail, complete } = await copiesWithFailingDisk();
      await fail();
      await a.handle.destroy({ timeoutMs: 1_000 });
      expect(disk.touched.filter(({ held }) => !held)).toEqual([]);
      const b = await start();
      await takes(b);
      await complete(b);
    }, 60_000);
  });
});
