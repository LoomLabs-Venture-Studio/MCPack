/**
 * Who writes next in one copy (`src/journal/writer.ts`): flushes and exclusive sections (a compaction, the deletion of
 * `journal.kept`) take turns, so callers that always have something to write don't keep a section waiting, and sections
 * asked for without end don't keep the callers waiting.
 *
 * The turns are counted, not timed: how many batches were written between the moment a section was asked for and its
 * turn. Where that could go on without end, the callers stop after {@link LONG} batches, and the count shows it.
 */
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { JournalChain, prepareRecord } from '../src/journal/chain.js';
import type { PreparedRecord } from '../src/journal/chain.js';
import { KEPT_FILE } from '../src/journal/compaction.js';
import { createFileStateStore, JOURNAL_FILE } from '../src/journal/file-store.js';
import type { FileStateStore, FileStoreOptions } from '../src/journal/file-store.js';
import { createFileOps } from '../src/journal/fileops.js';
import type { FileOps } from '../src/journal/fileops.js';
import type { LockMode, LockName, LockProvider } from '../src/journal/locks.js';
import { inspectJournal } from '../src/journal/recover.js';
import type { WriteLock } from '../src/journal/wait.js';
import { JournalWriter } from '../src/journal/writer.js';
import type { EntryFailure, JournalWriterOptions, WriterEntry } from '../src/journal/writer.js';
import { createGateClock } from '../src/state/memory-store.js';
import { firstCheckpoint, stateRecord } from './support/journal-builder.js';
import { journalHome } from './support/journal-gate.js';

/** Batches after which the callers stop: a section that had no turn by then had none to come. */
const LONG = 60;
const SETTING = Object.freeze({ alg: 'sha384', contentKeyId: 'k1', principalKeyId: 'p1' } as const);

const turnOfTheLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
async function until(what: () => boolean): Promise<void> {
  while (!what()) await turnOfTheLoop();
}

// ─── The writer alone ─────────────────────────────────────────────────────────

/** A writer over a disk and a lock that only write down what they are asked, in order. */
function rig(options: Partial<JournalWriterOptions> = {}) {
  const log: string[] = [];
  const control = { lockBusy: false, fsyncFails: false, damaged: false, batches: 0 };
  let held = false;
  const lock = {
    async acquire({ signal }: { signal?: AbortSignal } = {}) {
      while (control.lockBusy) {
        if (signal?.aborted === true) return false;
        await turnOfTheLoop();
      }
      if (held) throw new Error('the lock was asked for while it was held');
      held = true;
      log.push('lock');
      return true;
    },
    release() {
      if (!held) throw new Error('the lock was released twice');
      held = false;
      log.push('release');
    },
    get held() {
      return held;
    },
    contended: false,
    handoffWindowMs: 0,
  } as unknown as WriteLock;
  const fileOps = {
    async appendAt() {
      log.push('append');
    },
    async fsync() {
      await turnOfTheLoop();
      if (control.fsyncFails) throw new Error('EIO');
      log.push('fsync');
      control.batches += 1;
    },
  } as unknown as FileOps;
  let first = true;
  const writer = new JournalWriter({
    fileOps,
    fd: 0,
    offset: 0,
    chain: JournalChain.empty(),
    lock,
    writer: 1,
    clock: createGateClock(),
    idleFlushMs: 1,
    beforeWrite: async (): Promise<readonly PreparedRecord[]> => {
      log.push('catch-up');
      if (control.damaged) throw new Error('damaged');
      if (!first) return [];
      first = false;
      return [prepareRecord(firstCheckpoint(SETTING, Date.now()), 'sha384')];
    },
    ...options,
  });
  const failures: EntryFailure[] = [];
  const entry = (key: string, done: () => void, more: Partial<WriterEntry> = {}): WriterEntry => ({
    records: [prepareRecord(stateRecord(key, 1), 'sha384')],
    keys: new Set([key]),
    durable: true,
    decides: false,
    notAfter: undefined,
    bytes: 600,
    done,
    fail: (failure) => void failures.push(failure),
    ...more,
  });
  /** Callers that commit again in the moment their last batch is done: the queue is never empty when a flush ends. */
  const callers = (n: number, more: Partial<WriterEntry> = {}) => {
    const state = { on: true, commits: 0 };
    const commit = (key: string): void =>
      writer.enqueue(entry(key, () => {
        state.commits += 1;
        if (state.on && control.batches < LONG) commit(key);
      }, more));
    for (let i = 0; i < n; i += 1) commit(`caller/${i}`);
    return state;
  };
  const section = (name: string): Promise<string | undefined> =>
    writer.exclusive(async () => {
      log.push(name);
      await turnOfTheLoop();
      return name;
    });
  /** The log as turns: a batch, or a section by its name; each must be whole and in order. */
  const turns = (): string[] => {
    const out: string[] = [];
    for (let at = 0; at < log.length; ) {
      const end = log.indexOf('release', at);
      const turn = log.slice(at, end === -1 ? undefined : end + 1);
      expect([turn[0], turn[1], end === -1 ? 'release' : turn.at(-1)]).toEqual(['lock', 'catch-up', 'release']);
      const work = turn.slice(2, end === -1 ? undefined : -1).join(' ');
      out.push(work === 'append fsync' ? 'batch' : work);
      at += turn.length;
    }
    return out;
  };
  return { writer, control, log, failures, entry, callers, section, turns, held: () => held };
}

describe('the writer: flushes and exclusive sections take turns', () => {
  it.each([1, 3, 8])('with %i callers that always commit, a section runs right after the batch in flight', async (n) => {
    const r = rig();
    const callers = r.callers(n);
    await until(() => r.control.batches === 5);
    expect(await r.section('section')).toBe('section');
    await until(() => r.control.batches >= 10);
    callers.on = false;
    await r.writer.drain();
    // The sixth batch was in flight.
    expect(r.turns().indexOf('section')).toBe(6);
    expect(r.failures).toEqual([]);
    expect(callers.commits).toBe(n * (r.turns().length - 1));
  });

  it.each([1, 3, 8])('with %i callers that always commit, several sections run in the order they were asked for, each after one batch', async (n) => {
    const r = rig();
    const callers = r.callers(n);
    await until(() => r.control.batches === 5);
    const names = ['s1', 's2', 's3', 's4', 's5'];
    expect(await Promise.all(names.map((name) => r.section(name)))).toEqual(names);
    callers.on = false;
    await r.writer.drain();
    expect(r.turns().slice(5)).toEqual(['batch', 's1', 'batch', 's2', 'batch', 's3', 'batch', 's4', 'batch', 's5', 'batch']);
    expect(r.failures).toEqual([]);
  });

  it('sections asked for without end leave every other turn to the callers, and to records that wait for no flush of their own', async () => {
    // The idle timer never comes: the section that waits is what gets such a record written.
    const r = rig({ idleFlushMs: 60_000 });
    let on = true;
    let sections = 0;
    // Two askers, so one section always waits while the other runs.
    const asking = ['a', 'b'].map(async (name) => {
      while (on) {
        await r.section(name);
        sections += 1;
      }
    });
    const callers = r.callers(1);
    await until(() => sections >= 20);
    expect(callers.commits).toBeGreaterThanOrEqual(19);
    callers.on = false;
    await until(() => r.turns().slice(-2).every((turn) => turn !== 'batch'));
    // Now only sections run. A record with `durable: false` gets the next turn all the same.
    let written = false;
    const before = sections;
    r.writer.enqueue(r.entry('settled', () => (written = true), { durable: false }));
    await until(() => written || sections >= before + LONG);
    expect(written).toBe(true);
    expect(sections - before).toBeLessThanOrEqual(2);
    on = false;
    await Promise.all(asking);
    await r.writer.drain();
  });

  it('flushing everything queued reaches its end with sections waiting, and nothing queued is left', async () => {
    const r = rig();
    let done = 0;
    // Each batch is at its limit of bytes, so every one needs a flush of its own.
    for (let i = 0; i < 6; i += 1) r.writer.enqueue(r.entry(`k/${i}`, () => (done += 1), { durable: i === 0, bytes: 4 * 1024 * 1024 }));
    const sections = ['s1', 's2'].map((name) => r.section(name));
    await r.writer.flushQueued();
    expect(done).toBe(6);
    expect(await Promise.all(sections)).toEqual(['s1', 's2']);
    expect(r.turns()).toEqual(['batch', 's1', 'batch', 's2', 'batch', 'batch', 'batch', 'batch']);
    await r.writer.drain();
  });

  it('a batch in flight that fails: the sections that wait never run, and the copy keeps the lock', async () => {
    const r = rig();
    r.callers(3);
    await until(() => r.control.batches === 3);
    r.control.fsyncFails = true;
    expect(await Promise.all([r.section('s1'), r.section('s2')])).toEqual([undefined, undefined]);
    expect(await r.section('later')).toBeUndefined();
    expect(r.writer.failure).not.toBeNull();
    expect(r.failures.map((f) => f.kind)).toEqual(['failed', 'failed', 'failed']);
    expect(r.turns().filter((turn) => turn.startsWith('s'))).toEqual([]);
    expect(r.held()).toBe(true);
    await r.writer.drain();
    expect(r.held()).toBe(true);
  });

  it('a catch-up that finds the journal damaged ends the queue and the sections that wait, and keeps the lock', async () => {
    const r = rig();
    r.callers(1);
    await until(() => r.control.batches === 3);
    const first = r.writer.exclusive(async () => {
      r.control.damaged = true;
      return 'first';
    });
    const others = ['s2', 's3'].map((name) => r.section(name));
    expect(await first).toBe('first');
    expect(await Promise.all(others)).toEqual([undefined, undefined]);
    expect(r.control.batches).toBeLessThan(10);
    expect(r.writer.failure).not.toBeNull();
    expect(r.failures.map((f) => f.kind)).toEqual(['failed']);
    expect(r.held()).toBe(true);
    await r.writer.drain();
  });

  it('a section that throws does so to its caller only: the next one, the callers and a close go on', async () => {
    const r = rig();
    const callers = r.callers(1);
    await until(() => r.control.batches === 3);
    const thrown = r.writer.exclusive(async () => {
      throw new Error('no room');
    });
    const next = r.section('next');
    await expect(thrown).rejects.toThrow('no room');
    expect(await next).toBe('next');
    expect(r.control.batches).toBeLessThan(10);
    const before = callers.commits;
    await until(() => callers.commits > before + 2);
    // A close that waits for a section which then throws.
    let begun = false;
    const last = r.writer.exclusive(async () => {
      begun = true;
      await turnOfTheLoop();
      throw new Error('no room again');
    });
    last.catch(() => undefined);
    await until(() => begun);
    callers.on = false;
    await r.writer.drain();
    await expect(last).rejects.toThrow('no room again');
    expect(r.held()).toBe(false);
    expect(r.failures).toEqual([]);
  });

  it('a close waits for the section that runs, writes what is queued, and begins none of the sections that wait', async () => {
    const r = rig();
    const callers = r.callers(3);
    await until(() => r.control.batches === 3);
    let begun = false;
    let finish!: () => void;
    const running = r.writer.exclusive(async () => {
      begun = true;
      await new Promise<void>((resolve) => (finish = resolve));
      r.log.push('running');
      return 'ran to its end';
    });
    const waiting = r.section('waiting');
    await until(() => begun);
    expect(r.control.batches).toBeLessThan(10);
    callers.on = false;
    let closed = false;
    const closing = r.writer.drain().then(() => (closed = true));
    expect(await waiting).toBeUndefined();
    for (let i = 0; i < 5; i += 1) await turnOfTheLoop();
    expect(closed).toBe(false);
    expect(await r.section('asked for while it closes')).toBeUndefined();
    finish();
    expect(await running).toBe('ran to its end');
    await closing;
    expect(r.turns().slice(-2)).toEqual(['running', 'batch']);
    expect(r.failures).toEqual([]);
    expect(r.held()).toBe(false);
    expect(await r.section('asked for after the close')).toBeUndefined();
  });

  it('a close whose time runs out while another copy holds the lock: the batch and the sections that wait end, and nothing is written', async () => {
    const r = rig();
    r.control.lockBusy = true;
    r.writer.enqueue(r.entry('a', () => undefined));
    const sections = [r.section('s1'), r.section('s2')];
    await r.writer.drain({ timeoutMs: 20 });
    expect(await Promise.all(sections)).toEqual([undefined, undefined]);
    expect(r.failures.map((f) => f.kind)).toEqual(['failed']);
    expect(r.log).toEqual([]);
  });

  it('a superseded copy refuses its fenced batches, writes the others, and its sections keep their turns', async () => {
    let superseded = false;
    const r = rig({ superseded: () => superseded });
    const callers = r.callers(1);
    await until(() => r.control.batches === 3);
    superseded = true;
    r.writer.enqueue(r.entry('fenced', () => undefined, { fenced: true }));
    expect(await Promise.all([r.section('s1'), r.section('s2')])).toEqual(['s1', 's2']);
    callers.on = false;
    await r.writer.drain();
    expect(r.failures).toEqual([{ kind: 'conflict', conflict: 'superseded' }]);
    expect(r.turns().slice(3, 7)).toEqual(['batch', 's1', 'batch', 's2']);
  });
});

// ─── The store: compaction and the deletion of journal.kept ───────────────────

/**
 * The locks several copies in one process share. A copy that met the write lock busy gets it next: between processes the
 * waiting copy tries again within microseconds, but here it shares the event loop with the copy that writes.
 */
function sharedLocks(): { copy(): LockProvider } {
  const holders = new Map<LockName, Map<object, LockMode>>();
  const on = (name: LockName): Map<object, LockMode> => {
    if (!holders.has(name)) holders.set(name, new Map());
    return holders.get(name)!;
  };
  let next: object | null = null;
  return {
    copy() {
      const me = {};
      const take = (name: LockName, mode: LockMode): boolean => {
        const map = on(name);
        if (name === 'write' && next !== null && next !== me) return false;
        if (mode === 'exclusive' ? map.size > 0 : [...map.values()].includes('exclusive')) {
          if (name === 'write') next = me;
          return false;
        }
        if (name === 'write') next = null;
        map.set(me, mode);
        return true;
      };
      return {
        tryExclusive: (name: LockName) => take(name, 'exclusive'),
        tryShared: (name: LockName) => take(name, 'shared'),
        release: (name: LockName) => void on(name).delete(me),
        held: (name: LockName) => on(name).get(me) ?? null,
        close: () => {
          if (next === me) next = null;
          holders.forEach((map) => map.delete(me));
        },
      } as LockProvider;
    },
  };
}

const open: FileStateStore[] = [];
afterEach(async () => {
  for (const store of open.splice(0)) await store.close();
});

/** One copy: its store, a count of its flushes, and callers that always commit. */
async function copyOver(dir: string, locks: LockProvider, options: Partial<FileStoreOptions> = {}) {
  const count = { flushes: 0 };
  const store = createFileStateStore({
    dir,
    fileOps: createFileOps(),
    locks,
    clock: createGateClock(),
    setting: SETTING,
    identity: { generation: 1, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode: 'enforce' },
    policyHash: `sha384:${'4b'.repeat(48)}`,
    idleFlushMs: 1,
    durableWaitTimeoutMs: 30_000,
    flushStamps: (_waitStart, _acquired, _released, kind) => void (kind === 'flush' && (count.flushes += 1)),
    log: () => undefined,
    ...options,
  });
  await store.open();
  open.push(store);
  /** Each commits again as soon as its last commit is answered, until told to stop. */
  const callers = (name: string, n: number) => {
    const state = { on: true, commits: 0, refused: [] as unknown[] };
    const all = Promise.all(Array.from({ length: n }, async (_, i) => {
      while (state.on) {
        const answer = await store.commit({ put: { [`${name}/${i}`]: { c: state.commits } } });
        if (answer.ok) state.commits += 1;
        else state.refused.push(answer);
      }
    }));
    return { state, stop: async () => void ((state.on = false), await all) };
  };
  return { store, count, callers };
}

/** The journal on disk reads to its end, without damage or a torn tail. */
async function intact(dir: string): Promise<void> {
  expect(await inspectJournal(join(dir, JOURNAL_FILE), createFileOps())).toMatchObject({ damage: null, tornTail: null });
}

/** Runs `work` beside the callers; once the copy flushed more than {@link LONG} times, they stop, so that work they held up can end. */
async function beside<T>(work: () => Promise<T>, count: { flushes: number }, stop: () => Promise<void>): Promise<{ readonly result: T; readonly flushes: number }> {
  let flushes: number | undefined;
  count.flushes = 0;
  const ended = work().then((result) => ((flushes = count.flushes), result));
  ended.catch(() => undefined);
  await until(() => flushes !== undefined || count.flushes > LONG);
  const seen = flushes ?? count.flushes;
  if (flushes === undefined) await stop();
  return { result: await ended, flushes: seen };
}

const COMPACT = { eventsFloor: Number.MAX_SAFE_INTEGER, checkpoints: false, anchoredSeq: null, fence: {} };

describe('the store: a compaction beside callers that always commit', () => {
  it.each([1, 3, 8])('%i callers: it runs within two batches, and so does the deletion of journal.kept', async (n) => {
    const h = await journalHome();
    const { store, count, callers } = await copyOver(h.dir, sharedLocks().copy());
    for (let i = 0; i < 200; i += 1) await store.commit({ put: { again: { i, pad: 'x'.repeat(2_000) } } });
    const size = (): number => statSync(join(h.dir, JOURNAL_FILE)).size;
    const before = size();
    const writing = callers('caller', n);
    await until(() => writing.state.commits >= 5 * n);

    // Its snapshot is drafted first, beside the writes; what counts is the turn it then asks for.
    const compacted = await beside(() => store.compact({ ...COMPACT, afterDraft: async () => void (count.flushes = 0) }), count, writing.stop);
    expect(compacted.result).toMatchObject({ done: true });
    expect(compacted.flushes).toBeLessThanOrEqual(2);
    expect(size()).toBeLessThan(before / 4);

    const record = (await store.get<{ restatementSeq: number; kept: object | null }>('mcpack/compaction'))!;
    expect(existsSync(join(h.dir, KEPT_FILE))).toBe(true);
    expect(await store.commit({ put: { 'mcpack/compaction': { ...record.value, kept: null }, 'mcpack/sink': { v: 0, evidenceSeq: 1_000_000 } } })).toEqual({ ok: true });
    const deleted = await beside(() => store.deleteKeptFile(record.value.restatementSeq), count, writing.stop);
    expect(deleted).toMatchObject({ result: true });
    expect(deleted.flushes).toBeLessThanOrEqual(2);
    expect(existsSync(join(h.dir, KEPT_FILE))).toBe(false);

    await writing.stop();
    expect(writing.state.refused).toEqual([]);
    await store.close();
    await intact(h.dir);
  });

  it('two copies with callers that always commit: each compacts in its turn, and no commit of either is lost or refused', async () => {
    const h = await journalHome();
    const locks = sharedLocks();
    const a = await copyOver(h.dir, locks.copy());
    const b = await copyOver(h.dir, locks.copy());
    const writing = [a.callers('a', 3), b.callers('b', 3)];
    const stop = async (): Promise<void> => void (await Promise.all(writing.map((w) => w.stop())));
    await until(() => writing.every((w) => w.state.commits >= 15));
    for (const copy of [a, b]) {
      const compacted = await beside(() => copy.store.compact({ ...COMPACT, afterDraft: async () => void (copy.count.flushes = 0) }), copy.count, stop);
      expect(compacted.result).toMatchObject({ done: true });
      expect(compacted.flushes).toBeLessThanOrEqual(2);
      const record = (await copy.store.get<{ restatementSeq: number; kept: object | null }>('mcpack/compaction', { fresh: true }))!;
      if (record.value.kept !== null) await copy.store.commit({ put: { 'mcpack/compaction': { ...record.value, kept: null } } });
      const commits = writing.map((w) => w.state.commits);
      await until(() => writing.every((w, i) => w.state.commits >= commits[i]! + 6));
    }
    await stop();
    expect(writing.map((w) => w.state.refused)).toEqual([[], []]);
    await a.store.catchUp();
    await b.store.catchUp();
    for (const copy of [a, b]) {
      for (const [name, i] of ['a', 'b'].flatMap((name) => [0, 1, 2].map((i) => [name, i] as const))) {
        expect((await copy.store.get(`${name}/${i}`))?.value).toEqual((await a.store.get(`${name}/${i}`))?.value);
      }
    }
    await a.store.close();
    await b.store.close();
    await intact(h.dir);
  });

  it('a store closed after a compaction made its draft and before its turn: every commit is written, and the journal is not compacted', async () => {
    const h = await journalHome();
    const { store, count, callers } = await copyOver(h.dir, sharedLocks().copy());
    const writing = callers('caller', 3);
    await until(() => writing.state.commits >= 15);
    let closing: Promise<void> | undefined;
    const outcome = await store.compact({
      ...COMPACT,
      afterDraft: async () => {
        count.flushes = 0;
        writing.state.on = false;
        closing = store.close();
      },
    });
    expect(outcome).toEqual({ done: false, reason: 'unavailable' });
    await closing;
    await writing.stop();
    expect(writing.state.refused).toEqual([]);
    expect(existsSync(join(h.dir, KEPT_FILE))).toBe(false);
    await intact(h.dir);
  });
});
