/**
 * T-M9 harness (plan 19-01): unit tests for the lock-handoff decision test
 * (19-TM9-lock-handoff.md). Covers:
 * - TM9-1: the pre-registered rule;
 * - TM9-2: refused filesystems;
 * - TM9-3: lock wait from flush-ready;
 * - TM9-4: busy_timeout 0, and only fsync awaited under the lock;
 * - TM9-5: relay frames;
 * - the session plan, flush analysis and journal check the orchestrator
 *   relies on.
 *
 * Timeouts: no test here is about a timeout. Tests that start a worker
 * thread or a socket get a generous timeout, so a slow CI runner never
 * fails them.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync, openSync, closeSync, constants as fsc } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Socket } from 'node:net';
import { Client } from '@modelcontextprotocol/client';
import { Server } from '@modelcontextprotocol/server';
import {
  decide,
  decideV2,
  judgeHandoff,
  judgeII,
  judgeWA,
  judgeWB,
  JUDGED_REPS,
  LONGEST_CALL_MS,
  SIMPLICITY_ORDER,
  DECISION_BOARD,
} from './harness/lock-handoff/rule.js';
import type { PlatformVerdicts, PlatformVerdictsV2 } from './harness/lock-handoff/rule.js';
import {
  REFUSED_FILESYSTEMS,
  checkSessionDirectory,
  copyShapes,
  FULL_COUNTS,
  handoffDelays,
  lockSelfCheck,
  startProbe,
  handoffs,
  median,
  resultRowsV2,
  verdictsWithout,
  overlappingHolds,
  overtakeCounts,
  sessionPlan,
  REPORTED_REPS,
} from './harness/lock-handoff/run.js';
import type { Flush, RunRecord } from './harness/lock-handoff/run.js';
import { CallSite, ConflictError, JournalWriter, WD_KEY, W1_RECORD_BYTES, checkJournal, w1Records } from './harness/lock-handoff/writer.js';
import type { BatchLock, FlushStat, WriterIo } from './harness/lock-handoff/writer.js';
import { STRATEGIES, createStrategy, initLockDatabase, lifetimeLock, noLock, pollDelayMs } from './harness/lock-handoff/strategies.js';
import {
  FrameDecoder,
  RelayClient,
  SocketTransport,
  connectSocket,
  encodeFrame,
  listenGate,
  serveCommitLoop,
  socketDirectory,
} from './harness/lock-handoff/relay.js';
import { w1Args } from './harness/corpus.js';

const SLOW = { timeout: 60_000 };
const dirs: string[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'tm9-test-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

// ─── TM9-1: the rule ────────────────────────────────────────────────────────

const F = 8;
const reps = (x: number, spread = 0.1): number[] => Array.from({ length: JUDGED_REPS }, (_, i) => x + (i % 5) * spread);
const full = { complete: true, reps: JUDGED_REPS };

/** A platform's verdicts: `wa`/`wb` list the variants that pass; `starve` the ones whose WB starves (added latency fine). */
function platform(opts: { wa: string[]; wb: string[]; starve?: string[]; iiMeets: boolean }): PlatformVerdicts {
  const wa = {} as Record<(typeof STRATEGIES)[number], ReturnType<typeof judgeWA>>;
  const wb = {} as Record<(typeof STRATEGIES)[number], ReturnType<typeof judgeWB>>;
  for (const s of STRATEGIES) {
    wa[s] = judgeWA(reps(opts.wa.includes(s) ? 1 : F), F, full);
    const starved = opts.starve?.includes(s) ?? false;
    const ok = opts.wb.includes(s) || starved;
    wb[s] = judgeWB(reps(ok ? 0.5 : 2 * F), reps(starved ? 4 : 0, 0), reps(50, 0), F, full);
  }
  return { fsyncP99Ms: F, wa, wb, ii: judgeII(reps(opts.iiMeets ? 3 : 40), F, full) };
}

describe('T-M9 rule (rule.ts)', () => {
  it('TM9-1: (i) with the simplest strategy that passes WA and WB on both required platforms', () => {
    const p = platform({ wa: ['I-bell', 'I-worker'], wb: ['I-bell', 'I-worker'], iiMeets: true });
    const d = decide({ 'linux-ci': p, 'board-machine': p });
    expect(d).toEqual({ kind: 'i', variant: 'I-bell', line: 'Decision: (i) with I-bell' });
    expect(d.kind === 'i' && d.line).toMatch(/^Decision: \(i\) with (I-poll|I-spin|I-bell|I-worker)$/);
  });

  it('TM9-1: a strategy must pass on every required platform; one platform alone does not choose it', () => {
    const linux = platform({ wa: ['I-poll', 'I-worker'], wb: ['I-poll', 'I-worker'], iiMeets: true });
    const board = platform({ wa: ['I-worker'], wb: ['I-worker'], iiMeets: true });
    expect(decide({ 'linux-ci': linux, 'board-machine': board })).toMatchObject({ kind: 'i', variant: 'I-worker' });
  });

  it('TM9-1: board when only WB starves (WA passes, WB added latency within the line)', () => {
    const p = platform({ wa: [...STRATEGIES], wb: [], starve: [...STRATEGIES], iiMeets: true });
    for (const s of STRATEGIES) {
      expect(p.wa[s].pass).toBe(true);
      expect(p.wb[s].added!.pass).toBe(true);
      expect(p.wb[s].starved).toBe(true);
      expect(p.wb[s].pass).toBe(false);
    }
    expect(decide({ 'linux-ci': p, 'board-machine': p })).toEqual({ kind: 'board', row: 2, line: DECISION_BOARD, missing: [] });
  });

  it('TM9-1: board otherwise: row 2 when (ii) meets the budget on both platforms, row 3 when it does not', () => {
    const meets = platform({ wa: [], wb: [...STRATEGIES], iiMeets: true });
    const misses = platform({ wa: [], wb: [...STRATEGIES], iiMeets: false });
    expect(decide({ 'linux-ci': meets, 'board-machine': meets })).toMatchObject({ kind: 'board', row: 2 });
    expect(decide({ 'linux-ci': meets, 'board-machine': misses })).toMatchObject({ kind: 'board', row: 3 });
  });

  it('TM9-1: one platform missing: pending while a strategy could still pass, board once the present platform rules out all', () => {
    const passing = platform({ wa: ['I-spin'], wb: ['I-spin'], iiMeets: true });
    const failing = platform({ wa: [], wb: [], iiMeets: true });
    expect(decide({ 'board-machine': passing })).toEqual({ kind: 'pending', missing: ['linux-ci'] });
    expect(decide({ 'board-machine': failing })).toEqual({ kind: 'board', row: null, line: DECISION_BOARD, missing: ['linux-ci'] });
    expect(decide({})).toEqual({ kind: 'pending', missing: ['linux-ci', 'board-machine'] });
  });

  it('TM9-1: WA needs all 15 complete runs and the interval upper bound within half of fsync_p99', () => {
    expect(judgeWA(reps(1), F, full).pass).toBe(true);
    expect(judgeWA(reps(1), F, { complete: false, reps: JUDGED_REPS }).pass).toBe(false);
    expect(judgeWA(reps(1).slice(1), F, full).pass).toBe(false);
    expect(judgeWA(reps(F / 2, 0), F, full).pass).toBe(true);
    expect(judgeWA(reps(F / 2 + 0.001, 0), F, full).pass).toBe(false);
    const withNaN = [...reps(1).slice(1), Number.NaN];
    expect(judgeWA(withNaN, F, full)).toMatchObject({ pass: false, lockWait: null });
  });

  it('TM9-1: WB starves on a call longer than the 2,000 ms durable-wait timeout, even with no overtakes', () => {
    const long = reps(50, 0);
    long[7] = LONGEST_CALL_MS + 1;
    const v = judgeWB(reps(0.5), reps(0, 0), long, F, full);
    expect(v).toMatchObject({ starved: true, pass: false });
    expect(judgeWB(reps(0.5), reps(1, 0), reps(LONGEST_CALL_MS, 0), F, full)).toMatchObject({ starved: false, pass: true });
  });

  it('TM9-1: the simplicity order is the registered one and covers every strategy', () => {
    expect(SIMPLICITY_ORDER).toEqual(['I-poll', 'I-spin', 'I-bell', 'I-worker']);
    expect([...STRATEGIES]).toEqual([...SIMPLICITY_ORDER]);
  });
});

// ─── TM9-1 (v2): Amendment 1's rule ──────────────────────────────────────────

/** v2 verdicts: `pass` variants' handoff p99s sit at `passAt`, the others at `failAt` (ms), against fsync_p99 `f`. */
function platformV2(f: number, pass: string[], passAt: number, failAt: number): PlatformVerdictsV2 {
  const wa = {} as Record<(typeof STRATEGIES)[number], ReturnType<typeof judgeHandoff>>;
  const wb = {} as Record<(typeof STRATEGIES)[number], ReturnType<typeof judgeHandoff>>;
  for (const s of STRATEGIES) {
    const x = reps(pass.includes(s) ? passAt : failAt, 0.01);
    wa[s] = judgeHandoff(x, f, full);
    wb[s] = judgeHandoff(x, f, full);
  }
  return { fsyncP99Ms: f, wa, wb };
}

describe('T-M9 rule v2 (Amendment 1)', () => {
  it('TM9-1 (v2): (i) with the simplest strategy whose p99 handoff delay is within half of fsync_p99 on WA and WB, on both platforms', () => {
    const p = platformV2(F, ['I-spin', 'I-worker'], 0.4, F);
    expect(p.wa['I-spin']).toMatchObject({ line: F / 2, pass: true });
    expect(p.wa['I-poll'].pass).toBe(false);
    expect(decideV2({ 'linux-ci': p, 'board-machine': p })).toEqual({ kind: 'i', variant: 'I-spin', line: 'Decision: (i) with I-spin' });
    // WB alone failing rules a strategy out.
    const wbFails = { ...p, wb: { ...p.wb, 'I-spin': judgeHandoff(reps(F), F, full) } };
    expect(decideV2({ 'linux-ci': p, 'board-machine': wbFails })).toMatchObject({ kind: 'i', variant: 'I-worker' });
  });

  it('TM9-1 (v2): with none passing, Q10 option 1 is taken only under 1 ms on WA and WB on both platforms; otherwise board', () => {
    // fsync_p99 1.5 ms: the v2 line is 0.75 ms, so 0.85 ms fails v2 but is under option 1's 1 ms.
    const under = platformV2(1.5, ['I-bell'], 0.85, 3);
    expect(under.wa['I-bell'].pass).toBe(false);
    expect(decideV2({ 'linux-ci': under, 'board-machine': under })).toEqual({ kind: 'q10-option-1', variant: 'I-bell', line: DECISION_BOARD });
    const over = platformV2(1.5, ['I-bell'], 1.2, 3);
    expect(decideV2({ 'linux-ci': under, 'board-machine': over })).toEqual({ kind: 'board', line: DECISION_BOARD, missing: [] });
    const incomplete = { ...under, wa: { ...under.wa, 'I-bell': judgeHandoff(reps(0.85), 1.5, { complete: false, reps: JUDGED_REPS }) } };
    expect(decideV2({ 'linux-ci': incomplete, 'board-machine': under })).toMatchObject({ kind: 'board' });
  });

  it('TM9-1 (v2): pending while the other platform could still decide; board early only when both routes are ruled out', () => {
    expect(decideV2({ 'board-machine': platformV2(F, ['I-bell'], 0.4, F) })).toEqual({ kind: 'pending', missing: ['linux-ci'] });
    expect(decideV2({ 'board-machine': platformV2(1.5, ['I-bell'], 0.85, 3) })).toEqual({ kind: 'pending', missing: ['linux-ci'] });
    expect(decideV2({ 'board-machine': platformV2(F, [], 0.4, F) })).toEqual({ kind: 'board', line: DECISION_BOARD, missing: ['linux-ci'] });
  });

  it('TM9-1 (v2): the rows have the registered form', () => {
    const rows = resultRowsV2('board-machine', platformV2(F, ['I-bell'], 0.4, F));
    expect(rows).toHaveLength(8);
    expect(rows[2]).toMatch(/^\| WA-v2 \| board-machine \| I-bell \| 0\.4\d\d \| 4\.000 \| PASS \|$/);
    expect(rows[4]).toMatch(/^\| WB-v2 \| board-machine \| I-poll \| [\d.]+ \| 4\.000 \| FAIL \|$/);
  });
});

// ─── TM9-2: refused filesystems ─────────────────────────────────────────────

describe('T-M9 session directory (run.ts)', () => {
  it('TM9-2: tmpfs, 9p, overlayfs, NFS and the other network filesystems are refused through an injected statfs', () => {
    const named = new Map([...REFUSED_FILESYSTEMS].map(([type, name]) => [name, type]));
    expect(named.get('tmpfs')).toBe(0x01021994);
    expect(named.get('9p')).toBe(0x01021997);
    expect(named.get('overlayfs')).toBe(0x794c7630);
    expect(named.get('nfs')).toBe(0x6969);
    for (const name of ['ramfs', 'smb', 'cifs', 'smb2', 'fuse', 'ceph', 'afs']) expect(named.has(name)).toBe(true);
    for (const [type, name] of REFUSED_FILESYSTEMS) {
      expect(() => checkSessionDirectory('/session', { platform: 'linux', statfs: () => ({ type }) })).toThrow(new RegExp(`refused: .* on ${name} `));
    }
  });

  it('TM9-2: a sign-extended magic number is still refused; local filesystems are accepted and named', () => {
    expect(() => checkSessionDirectory('/s', { platform: 'linux', statfs: () => ({ type: 0xff534d42 | 0 }) })).toThrow(/cifs/);
    expect(checkSessionDirectory('/s', { platform: 'linux', statfs: () => ({ type: 0xef53 }) })).toEqual({ type: '0xef53', name: 'ext4' });
    expect(checkSessionDirectory('/s', { platform: 'linux', statfs: () => ({ type: 0x58465342 }) }).name).toBe('xfs');
    expect(checkSessionDirectory('/s', { platform: 'linux', statfs: () => ({ type: 0x12345678 }) }).name).toBe('other local');
  });

  it('TM9-2: macOS gives no Linux magic number, so nothing is refused by type there', () => {
    expect(checkSessionDirectory('/s', { platform: 'darwin', statfs: () => ({ type: 0x01021994 }) })).toEqual({
      type: '0x1021994',
      name: 'darwin (not checked by type)',
    });
  });
});

// ─── A memory file for the writer ───────────────────────────────────────────

interface MemFile {
  bytes: Buffer;
}
/** A memory-backed WriterIo; `fsync` is supplied by the test. */
function memIo(file: MemFile, fsync: () => Promise<void>, log?: string[]): WriterIo {
  return {
    size: () => {
      log?.push('size');
      return file.bytes.length;
    },
    read: (_fd, buf, position) => {
      log?.push('read');
      return file.bytes.copy(buf, 0, position, Math.min(file.bytes.length, position + buf.length));
    },
    write: (_fd, buf, offset, length, position) => {
      log?.push('write');
      const end = position + length;
      if (end > file.bytes.length) file.bytes = Buffer.concat([file.bytes, Buffer.alloc(end - file.bytes.length)]);
      buf.copy(file.bytes, position, offset, offset + length);
      return length;
    },
    fsync: () => {
      log?.push('fsync-start');
      return fsync().then(() => {
        log?.push('fsync-end');
      });
    },
  };
}

/** A lock whose acquisitions the test grants by hand. */
function manualLock(log?: string[]): BatchLock & { grants: (() => void)[] } {
  const grants: (() => void)[] = [];
  return {
    grants,
    acquire: () =>
      new Promise<number>((resolve) => {
        log?.push('acquire');
        grants.push(() => {
          log?.push('granted');
          resolve(1);
        });
      }),
    release: () => {
      log?.push('release');
    },
  };
}

// ─── TM9-3: lock wait from flush-ready ──────────────────────────────────────

describe('T-M9 writer (writer.ts)', () => {
  it('TM9-3: lock wait is measured from flush-ready to acquisition, never from call start', async () => {
    let now = 0n;
    const file: MemFile = { bytes: Buffer.alloc(0) };
    const fsyncs: (() => void)[] = [];
    const lock = manualLock();
    const stats: FlushStat[] = [];
    const writer = new JournalWriter({
      fd: 0,
      lock,
      writerNumber: 1,
      io: memIo(file, () => new Promise<void>((resolve) => fsyncs.push(resolve))),
      now: () => now,
      onFlush: (s) => stats.push(s),
    });
    const recs = w1Records(w1Args(1));
    // t=0: call 1 queues; its flush is ready at once and asks for the lock.
    const first = writer.append(recs.durable, { durable: true });
    expect(lock.grants).toHaveLength(1);
    lock.grants.shift()!();
    await tick();
    expect(fsyncs).toHaveLength(1);
    // t=1: call 2 starts and queues while flush 1 is in flight: no flush is ready yet.
    now = 1n;
    const second = writer.append(w1Records(w1Args(2)).durable, { durable: true });
    expect(lock.grants).toHaveLength(0);
    // t=5: flush 1's fsync returns; flush 2 becomes ready now and asks for the lock.
    now = 5n;
    fsyncs.shift()!();
    await first;
    await tick();
    expect(lock.grants).toHaveLength(1);
    // t=7: the lock is granted.
    now = 7n;
    lock.grants.shift()!();
    await tick();
    fsyncs.shift()!();
    await second;
    await tick();
    expect(stats.map((s) => [s.ready, s.acquired])).toEqual([
      [0n, 0n],
      [5n, 7n],
    ]);
    // Lock wait 2 (from flush-ready at 5), not 6 (from call 2's start at 1).
    expect(stats[1]!.acquired - stats[1]!.ready).toBe(2n);
  });

  it('TM9-4: while the writer holds the lock it awaits nothing but fsync, and releases before any other task runs', async () => {
    const log: string[] = [];
    const file: MemFile = { bytes: Buffer.alloc(0) };
    let finishFsync!: () => void;
    const lock = manualLock(log);
    const writer = new JournalWriter({
      fd: 0,
      lock,
      writerNumber: 1,
      io: memIo(file, () => new Promise<void>((resolve) => (finishFsync = resolve)), log),
    });
    const done = writer.append(w1Records(w1Args(1)).durable, { durable: true });
    lock.grants.shift()!();
    setImmediate(() => log.push('task'));
    await tick();
    // The grant runs catch-up, the write and fsync's start with no task in between.
    expect(log.slice(log.indexOf('granted'), log.indexOf('task'))).toEqual(['granted', 'size', 'write', 'fsync-start']);
    finishFsync();
    setImmediate(() => log.push('task-after-fsync'));
    await done;
    await tick();
    const end = log.indexOf('fsync-end');
    expect(log.slice(end, end + 2)).toEqual(['fsync-end', 'release']);
    expect(log.indexOf('release')).toBeLessThan(log.indexOf('task-after-fsync'));
  });

  it('TM9-4: no strategy source sets a non-zero busy_timeout or a DatabaseSync timeout', () => {
    for (const name of ['strategies.ts', 'relay.ts', 'copy.ts', 'writer.ts', 'run.ts']) {
      const text = readFileSync(new URL(`./harness/lock-handoff/${name}`, import.meta.url), 'utf8');
      for (const m of text.matchAll(/busy_timeout\s*=\s*(\d+)/g)) expect(m[1], `${name}: ${m[0]}`).toBe('0');
      expect(text, name).not.toMatch(/new DatabaseSync\([^)]*timeout/);
    }
  });

  it('TM9-4: every strategy, and the gate\'s lifetime lock, has busy_timeout 0 on its own connection', SLOW, async () => {
    const dir = tempDir();
    const lockPath = join(dir, 'write.lock');
    initLockDatabase(lockPath);
    const bellPath = join(dir, 'doorbell');
    writeFileSync(bellPath, '\0');
    for (const id of STRATEGIES) {
      const s = await createStrategy(id, { lockPath, bellPath, spinNs: 100_000n });
      try {
        expect(s.busyTimeoutMs(), id).toBe(0);
        expect(await s.acquire(), id).toBe(1);
        s.release();
      } finally {
        await s.close();
      }
    }
    const life = await lifetimeLock(lockPath);
    expect(life.busyTimeoutMs()).toBe(0);
    await life.close();
    expect(noLock().busyTimeoutMs()).toBeNull();
  });

  it('TM9-4: I-poll backs off 0, 1, 2, 2 … ms with 0 or 1 ms of jitter', () => {
    expect([0, 1, 2, 3, 9].map((k) => pollDelayMs(k, () => 0))).toEqual([0, 1, 2, 2, 2]);
    expect([0, 1, 2, 3].map((k) => pollDelayMs(k, () => 0.9))).toEqual([1, 2, 3, 3]);
  });

  it('writes the 19-FORMAT-DRAFT batch format; two writers catch up on each other and the chain verifies across them', async () => {
    const dir = tempDir();
    const path = join(dir, 'journal');
    const fd = () => openSync(path, fsc.O_RDWR | fsc.O_CREAT, 0o600);
    const fdA = fd();
    const fdB = fd();
    try {
      // A long idle timer keeps deferred records riding the durable flushes, so no extra
      // catch-up happens between calls and the reruns below are deterministic.
      const idleFlushMs = 3_600_000;
      const a = new JournalWriter({ fd: fdA, lock: noLock(), writerNumber: 1, trackKeys: true, idleFlushMs });
      const b = new JournalWriter({ fd: fdB, lock: noLock(), writerNumber: 2, trackKeys: true, idleFlushMs });
      const fail = (err: Error): never => {
        throw err;
      };
      const sites = [new CallSite(a, { turn: 'enqueue' }, fail), new CallSite(b, { turn: 'enqueue' }, fail)];
      // Strictly alternate, as the write lock would. A writer's view is as of its last catch-up, so
      // each call after the first finds the other writer's batch: it is refused once, catches up and reruns.
      const reruns: number[] = [];
      for (let i = 0; i < 6; i++) reruns.push(await sites[i % 2]!.call(w1Args(i)));
      expect(reruns).toEqual([0, 1, 1, 1, 1, 1]);
      await Promise.all([a.drain(), b.drain()]);
      expect(b.view(WD_KEY)).toBe(6);
      // a's view is one write behind until its next catch-up, so a direct stale compare-and-set is refused…
      await expect(a.append(w1Records(w1Args(9)).durable, { durable: true, cas: { key: WD_KEY, expect: 5, set: 6 } })).rejects.toBeInstanceOf(
        ConflictError,
      );
      // …and that flush's catch-up brought a up to date.
      expect(a.view(WD_KEY)).toBe(6);
      await Promise.all([a.drain(), b.drain()]);
      const check = checkJournal(path, { chain: true });
      // 6 durable pairs, plus the deferred pairs that rode later flushes; three batches or more per writer.
      expect(check.chainChecked).toBe(true);
      expect(check.records).toBe(check.lastSeq);
      expect(check.records).toBeGreaterThanOrEqual(12);
      expect(check.byWriter['1']).toBeGreaterThanOrEqual(3);
      expect(check.byWriter['2']).toBeGreaterThanOrEqual(3);
      // Any changed byte is found.
      const bytes = readFileSync(path);
      bytes[bytes.length - 5] ^= 0xff;
      writeFileSync(path, bytes);
      expect(() => checkJournal(path, { chain: false })).toThrow(/checksum/);
    } finally {
      closeSync(fdA);
      closeSync(fdB);
    }
  });

  it('W1 records have the registered body sizes', () => {
    const recs = w1Records(w1Args(12345));
    const sizes = [...recs.durable, ...recs.deferred].map((r) => JSON.stringify(r).length);
    expect(sizes).toEqual([W1_RECORD_BYTES.reservation, W1_RECORD_BYTES.authorized, W1_RECORD_BYTES.commit, W1_RECORD_BYTES.completed]);
  });

  it('WD: a call refused by a compare-and-set reruns from its turn and its records land once', async () => {
    const file: MemFile = { bytes: Buffer.alloc(0) };
    const writer = new JournalWriter({ fd: 0, lock: noLock(), writerNumber: 1, io: memIo(file, () => Promise.resolve()), trackKeys: true });
    const site = new CallSite(writer, { turn: 'enqueue' }, (err) => {
      throw err;
    });
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => site.call(w1Args(i))));
    expect(results.every((r) => r === 0)).toBe(true);
    expect(writer.view(WD_KEY)).toBe(10);
    await writer.drain();
    const durable = new CallSite(writer, { turn: 'durable' }, (err) => {
      throw err;
    });
    await Promise.all([durable.call(w1Args(20)), durable.call(w1Args(21))]);
    expect(writer.view(WD_KEY)).toBe(12);
  });
});

// ─── Flush analysis and the session plan ────────────────────────────────────

const flush = (proc: number, ready: number, acquired: number, releasing: number, attempts = 2): Flush => ({
  proc,
  ready,
  acquired,
  releasing,
  released: releasing + 1,
  attempts,
});

describe('T-M9 analysis and plan (run.ts)', () => {
  it('counts overtakes, handoffs and overlapping holds on one clock', () => {
    // Copy 1 is ready at 10 and waits while copy 0 takes the lock at 20 and 40; copy 1 gets it at 60.
    const fs = [flush(0, 0, 0, 15, 1), flush(0, 18, 20, 35), flush(0, 38, 40, 55), flush(1, 10, 60, 75)];
    expect(overtakeCounts(fs)).toEqual([0, 0, 0, 2]);
    // Only copy 1's acquisition follows another copy's release; copy 0 re-took its own lock.
    expect(handoffs(fs)).toEqual([60 - 55]);
    expect(overlappingHolds(fs)).toBeNull();
    expect(overlappingHolds([flush(0, 0, 0, 20), flush(1, 5, 10, 30)])).not.toBeNull();
    expect(median([3, 1, 2, 10])).toBe(2.5);
  });

  it('TM9-3 (v2): the handoff delay runs from the first release by another copy after the flush was ready, so overtaking holds count', () => {
    // Copy 1 is ready at 10 while copy 0 holds (0–15); copy 0 overtakes it twice (20–35, 40–55); copy 1 acquires at 60.
    const overtaken = [flush(0, 0, 0, 15, 1), flush(0, 18, 20, 35), flush(0, 38, 40, 55), flush(1, 10, 60, 75)];
    // Only copy 1 waited through another copy's release; its delay spans both overtaking holds.
    // Copy 0's re-acquisitions followed only its own releases, so they have none.
    expect(handoffDelays(overtaken)).toEqual([{ index: 3, ns: 60 - 15 }]);
    // A clean handoff: copy 1 acquires 2 after copy 0's release. A flush that found the lock free has no delay.
    const clean = [flush(0, 0, 0, 15, 1), flush(1, 5, 17, 30), flush(0, 40, 40, 50, 1)];
    expect(handoffDelays(clean)).toEqual([{ index: 1, ns: 2 }]);
  });

  it('--drop-reps (analysis only) recomputes a session without the listed repetitions', () => {
    const summary = (p99: number) => ({ n: 100, p50: p99, p95: p99, p99, p999: p99, max: p99, mean: p99 });
    const runs: RunRecord[] = [];
    for (let rep = 0; rep < JUDGED_REPS; rep++) {
      for (const cell of ['WA', 'WB'] as const) {
        for (const variant of ['B', ...STRATEGIES, 'II'] as const) {
          runs.push({
            rep,
            cell,
            variant,
            // Repetition 0 is incomplete and slow, so it fails the full set on its own.
            complete: rep !== 0,
            e2e: summary(rep === 0 ? 900 : 10),
            lockWait: summary(1),
            handoffDelay: summary(0.5),
            handoffDelayB: summary(0.5),
            overtakesB: { p99: 0, max: 0, mean: 0 },
          } as unknown as RunRecord);
        }
      }
    }
    const all = verdictsWithout(runs, F, []);
    const without = verdictsWithout(runs, F, [0]);
    expect(all.reps).toBe(JUDGED_REPS);
    expect(without.reps).toBe(JUDGED_REPS - 1);
    expect(all.v2.wa['I-bell'].pass).toBe(false);
    expect(without.v2.wa['I-bell']).toMatchObject({ pass: true, complete: true });
    expect(without.v2.wa['I-bell'].handoff!.n).toBe(JUDGED_REPS - 1);
    expect(without.v1.wa['I-bell'].pass).toBe(true);
  });

  it('the session plan follows the registration: 15 alternating repetitions, reported cells in 0, 3, 6, 9, 12, references around every repetition', () => {
    const steps = sessionPlan(JUDGED_REPS, REPORTED_REPS);
    const runs = steps.filter((s) => s.kind === 'run');
    expect(steps.filter((s) => s.kind === 'reference')).toHaveLength(16);
    expect(runs).toHaveLength(2 * 6 * 15 + 37 * 5);
    const rep = (n: number) => runs.filter((r) => r.rep === n && r.judged).map((r) => `${r.cell}:${r.variant}`);
    expect(rep(0).slice(0, 6)).toEqual(['WA:B', 'WA:I-poll', 'WA:I-spin', 'WA:I-bell', 'WA:I-worker', 'WA:II']);
    expect(rep(1).slice(0, 6)).toEqual(['WB:II', 'WB:I-worker', 'WB:I-bell', 'WB:I-spin', 'WB:I-poll', 'WB:B']);
    expect(new Set(runs.filter((r) => !r.judged).map((r) => r.rep))).toEqual(new Set(REPORTED_REPS));
  });

  it('copy shapes match the registered workloads', () => {
    const c = FULL_COUNTS;
    const workers = (w: Parameters<typeof copyShapes>[0], v: Parameters<typeof copyShapes>[1]) => copyShapes(w, v, c).map((s) => s.closedWorkers);
    expect(workers('WA', 'I-bell')).toEqual([16, 16]);
    expect(workers('WA', 'B')).toEqual([32]);
    expect(workers('WC', 'II')).toEqual([8, 8, 8, 8]);
    expect(workers('WU2', 'B')).toEqual([2]);
    const wb = copyShapes('WB', 'I-poll', c);
    expect(wb.map((s) => [s.closedWorkers, s.closedTarget, s.opener])).toEqual([
      [32, null, null],
      [0, null, { warm: 20, target: 300, intervalMs: 100 }],
    ]);
    expect(copyShapes('WB', 'B', c)[0]).toMatchObject({ closedWorkers: 32, closedTarget: null, opener: { target: 300 } });
    expect(copyShapes('WA', 'I-poll', c)[0]).toMatchObject({ closedWarm: 2000, closedTarget: 5000 });
    expect(copyShapes('WD', 'I-poll', c)[0]!.wd).toEqual({ turn: 'enqueue' });
    expect(copyShapes('WD-d', 'B', c)[0]!.wd).toEqual({ turn: 'durable' });
  });
});

// ─── The lock self-check (run.ts) ───────────────────────────────────────────

describe('T-M9 lock self-check (run.ts)', () => {
  it('passes in its fixed order every time: holder first, then the two refused processes', SLOW, async () => {
    for (let i = 0; i < 3; i++) expect(await lockSelfCheck(tempDir())).toEqual([]);
  });

  it('the probe never throws: commit without a held lock answers no-transaction', SLOW, async () => {
    const dir = tempDir();
    const path = join(dir, 'probe.lock');
    initLockDatabase(path);
    // Start b only after a holds the lock: two probes started together race for it.
    const a = startProbe('a', path);
    let b: ReturnType<typeof startProbe> | null = null;
    try {
      expect(await a.next()).toBe('got');
      b = startProbe('b', path);
      expect(await b.next()).toBe('busy');
      b.send('commit');
      expect(await b.next()).toBe('no-transaction');
      a.send('commit');
      expect(await a.next()).toBe('released');
      a.send('commit');
      expect(await a.next()).toBe('no-transaction');
      b.send('again');
      expect(await b.next()).toBe('got');
    } finally {
      a.kill();
      b?.kill();
    }
  });

  // These two are about the timeout and the exit handling, so they use short answer limits.
  it('a probe that dies is a failure with its reason, never a wait', SLOW, async () => {
    const failures = await lockSelfCheck(tempDir(), 5_000, 'process.exit(3)');
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/a process takes the free lock: holder exited \(3\) before answering/);
  });

  it('a probe that never answers is a failure after the answer limit, never a wait', SLOW, async () => {
    const failures = await lockSelfCheck(tempDir(), 300, 'setInterval(() => {}, 1000)');
    expect(failures).toEqual(['lock self-check: a process takes the free lock: holder gave no answer within 300 ms']);
  });
});

// ─── TM9-5: relay frames ────────────────────────────────────────────────────

describe('T-M9 relay (relay.ts)', () => {
  it('TM9-5: the frame decoder reassembles frames split at any byte, in order', () => {
    const values = [{ a: 1 }, 'héllo ✓ 世界', [1, 2, { b: null }], { big: 'x'.repeat(5000) }];
    const bytes = Buffer.concat(values.map(encodeFrame));
    const d = new FrameDecoder();
    const out: unknown[] = [];
    for (let i = 0; i < bytes.length; i++) out.push(...d.push(bytes.subarray(i, i + 1)));
    expect(out).toEqual(values);
    expect(d.pending).toBe(0);
    expect(new FrameDecoder().push(bytes)).toEqual(values);
    const huge = Buffer.alloc(4);
    huge.writeUInt32BE(0xffffffff, 0);
    expect(() => new FrameDecoder().push(huge)).toThrow(/over the limit/);
  });

  it('TM9-5: a relay round trip preserves every frame and its order', SLOW, async () => {
    const socketPath = socketDirectory(join(tempDir(), 'relay'));
    expect(lstatSync(join(socketPath, '..')).mode & 0o777).toBe(0o700);
    const server = await listenGate(socketPath, (socket: Socket) => {
      const d = new FrameDecoder();
      socket.on('data', (chunk: Buffer) => {
        for (const frame of d.push(chunk)) socket.write(encodeFrame({ echo: frame }));
      });
    });
    const socket = await connectSocket(socketPath);
    try {
      const sent = Array.from({ length: 300 }, (_, i) => ({ i, text: `frame ${i} ✓`, pad: 'y'.repeat((i * 997) % 70_000) }));
      const got: unknown[] = [];
      const d = new FrameDecoder();
      const all = new Promise<void>((resolve) => {
        socket.on('data', (chunk: Buffer) => {
          for (const f of d.push(chunk)) got.push((f as { echo: unknown }).echo);
          if (got.length === sent.length) resolve();
        });
      });
      for (const s of sent) socket.write(encodeFrame(s));
      await all;
      expect(got).toEqual(sent);
    } finally {
      socket.destroy();
      server.close();
    }
  });

  it('TM9-5: commit-loop requests and SDK messages cross the socket intact', SLOW, async () => {
    const socketPath = socketDirectory(join(tempDir(), 'relay'));
    const seen: string[] = [];
    const loop = await listenGate(socketPath, (socket) =>
      serveCommitLoop(socket, async (args) => {
        seen.push(args.idem);
        if (args.idem === 'op-3') throw new Error('refused');
      }),
    );
    const relay = new RelayClient(await connectSocket(socketPath));
    try {
      await Promise.all([1, 2, 4].map((i) => relay.call(w1Args(i))));
      await expect(relay.call(w1Args(3))).rejects.toThrow(/gate: Error: refused/);
      expect(seen).toEqual(['op-1', 'op-2', 'op-4', 'op-3']);
    } finally {
      relay.close();
      loop.close();
    }

    const sdkPath = socketDirectory(join(tempDir(), 'sdk'));
    const sdk = await listenGate(sdkPath, (socket) => {
      const s = new Server({ name: 'gate', version: '0' }, { capabilities: { tools: {} } });
      s.setRequestHandler('tools/list', () => ({ tools: [] }));
      s.setRequestHandler('tools/call', (req) => ({ content: [{ type: 'text' as const, text: `ran ${req.params.name}` }] }));
      void s.connect(new SocketTransport(socket));
    });
    const client = new Client({ name: 'relay', version: '0' });
    try {
      await client.connect(new SocketTransport(await connectSocket(sdkPath)));
      const results = await Promise.all(['a', 'b', 'c'].map((name) => client.callTool({ name, arguments: {} })));
      expect(results.map((r) => (r.content as { text: string }[])[0]!.text)).toEqual(['ran a', 'ran b', 'ran c']);
    } finally {
      await client.close();
      sdk.close();
    }
  });
});
