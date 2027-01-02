/**
 * Handing duties over between real copies (19-FIX-duties: the review's
 * I-3, I-4, I-6 and I-8, and C1/C2's timings). Each copy is a bare child
 * process running `dist/`'s duties over a real journal directory, real
 * `node:sqlite` lock files and real heartbeat files, at timings shortened
 * 1:5 (heartbeat 200 ms, retry 1 s, liveness 3 s). A copy's wall clock is
 * the system clock plus an offset it can step (`stepWall`); its steady clock
 * is the real one.
 *
 * - Simultaneous starts (C1): three copies at once, on a fresh journal, after
 *   a clean stop, and after all were killed: one holder per duty, no takeover.
 * - I-3: a copy whose first round waits on a slow duty start keeps beating
 *   every duty it took; the standby beside it takes none over.
 * - C2: a killed holder's duties move within a retry plus two beats of
 *   watching; a SIGSTOPped holder's about the liveness timeout after its last
 *   beat, and after SIGCONT it gives them up.
 * - I-4 (the review's T2b): a paused holder taken over and then killed; a
 *   third copy, started at once or watching for a while, takes the freed locks
 *   but leaves every duty to the live takeover holder.
 * - I-8 (T2d case 2): heartbeat files no copy can write: no ping-pong.
 * - I-6: a backward wall-clock step on the standby doesn't delay a takeover;
 *   a forward one during a stall well under the liveness timeout causes none.
 * - NEW-1: duties split across two copies, one compacts: the other's sweep,
 *   drain and events duties keep committing under their (renewed) fences.
 * - Carry 27 (20-02): with the beats and retries a minute apart, a refused
 *   commit the duty is told of renews its fence at once; one warning each.
 * - Carry 29 (20-02, R-1): a clean shutdown with the sweep stalled on a
 *   promise no handle keeps alive: the sweep duty's stop settles at its bound
 *   and the copy exits normally.
 *
 * Children run `dist/`: `npm run build` first. Each test is under 60 s; C1 has 180 s for the phases it runs again.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { CopyProcess, DIST } from '../support/copy-runner.js';

const HB = 200;
const RETRY = 1_000;
const LIVENESS = 3_000;
const ALL = ['listener', 'events', 'drain', 'sweep', 'compaction'] as const;
type Name = (typeof ALL)[number];

/** One copy: a journal store, its locks and its duties, answering JSON-line commands (CopyProcess's protocol). */
const CHILD = String.raw`
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const load = (rel) => import(new URL(rel, cfg.dist).href);
const { prepareJournalDir } = await load('journal/dir.js');
const { openJournalLocks } = await load('journal/locks.js');
const { createFileOps } = await load('journal/fileops.js');
const { createFileStateStore } = await load('journal/file-store.js');
const { createDuties, nodeHeartbeatIo, refusedOnFence } = await load('journal/duties.js');
// Carry 29: the sweep duty's real work around a sweep that never settles and holds no handle.
const stalledSweep = cfg.stalledSweepMs === undefined ? undefined : (await load('serve.js')).createSweepDuty(() => new Promise(() => {}), cfg.stalledSweepMs);
const dir = await prepareJournalDir(cfg.journalDir, { fileOps: createFileOps() });
const locks = await openJournalLocks(dir);
// Copies opening at once may find the presence lock busy for a moment (as startup does, wait for it).
for (let t0 = Date.now(); !locks.tryShared('presence'); ) {
  if (Date.now() - t0 > 10_000) throw new Error('no presence lock');
  await new Promise((resolve) => setTimeout(resolve, 20));
}
const store = createFileStateStore({
  durableWaitTimeoutMs: 30_000,
  dir, fileOps: createFileOps(), locks,
  setting: { alg: 'sha384', contentKeyId: 'k1', principalKeyId: 'k1' },
  identity: { generation: 1, fingerprint: 'sha384:' + '1'.repeat(96), manifest: 'sha384:' + 'e'.repeat(96), mode: 'enforce' },
  policyHash: 'sha384:' + 'b'.repeat(96),
});
await store.open();
let wallOffset = 0;
let failTouch = cfg.failTouch === true;
const heartbeat = {
  ...nodeHeartbeatIo,
  touch(path, ms) {
    if (failTouch) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    return nodeHeartbeatIo.touch(path, ms);
  },
};
const logs = [];
const duties = createDuties({
  journalDir: dir, locks, store,
  writer: () => store.writerNumber,
  gateNow: () => store.clock.now(),
  heartbeat,
  wallNow: () => Date.now() + wallOffset,
  heartbeatMs: cfg.heartbeatMs, livenessMs: cfg.livenessMs, retryMs: cfg.retryMs,
  log: (line) => logs.push(line),
});
const handles = {};
for (const name of cfg.names) {
  handles[name] = duties.register(
    name,
    name === 'sweep' && stalledSweep !== undefined
      ? stalledSweep.work
      : { start: () => new Promise((resolve) => setTimeout(resolve, cfg.slowStartMs?.[name] ?? 0)), stop: () => undefined },
  );
}
if (cfg.startAt !== undefined) await new Promise((resolve) => setTimeout(resolve, Math.max(0, cfg.startAt - Date.now())));
// The longest this copy's main thread stood still since here, by a plain timer that knows nothing of duties (C1).
let ticked = performance.now();
let longestStill = 0;
const still = () => Math.max(longestStill, performance.now() - ticked);
setInterval(() => { longestStill = still(); ticked = performance.now(); }, 50).unref();
const starting = duties.start();
if (cfg.slowStartMs === undefined) await starting;
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const ops = {
  state: () => {
    const m = duties.metrics();
    const out = {};
    for (const name of cfg.names) out[name] = { held: m[name].held, lockHeld: handles[name].lockHeld, epoch: m[name].epoch, takeovers: m[name].takeovers };
    return { duties: out, stillMs: still(), logs };
  },
  stepWall: ({ deltaMs }) => (wallOffset += deltaMs),
  // A commit under a held duty's fence, as the duty's work makes one: whether it went through.
  fenced: async ({ name }) => {
    const fence = handles[name].fence();
    if (fence === null) return 'not held';
    return (await store.commit({ expect: { ...fence }, put: { ['test/' + name + '/' + Math.random()]: 1 } })).ok;
  },
  // The same, as the duty's work does it since carry 27: a refusal on the fence is reported; then, one event-loop
  // turn later, one more commit with the handle's fence. Both results.
  fencedReported: async ({ name }) => {
    const fence = handles[name].fence();
    if (fence === null) return 'not held';
    const first = await store.commit({ expect: { ...fence }, put: { ['test/' + name + '/' + Math.random()]: 1 } });
    if (refusedOnFence(fence, first)) handles[name].fenceRefused(fence);
    await new Promise((resolve) => setImmediate(resolve));
    const again = handles[name].fence();
    if (again === null) return [first.ok, 'not held'];
    return [first.ok, (await store.commit({ expect: { ...again }, put: { ['test/' + name + '/' + Math.random()]: 1 } })).ok];
  },
  fill: async ({ n }) => {
    for (let i = 0; i < n; i += 1) await store.commit({ put: { ['fill/' + Math.random()]: { i } } });
    return true;
  },
  compact: async () => {
    await store.catchUp();
    return store.compact({ eventsFloor: Number.MAX_SAFE_INTEGER, checkpoints: false, anchoredSeq: null, fence: handles.compaction.fence() });
  },
  block: ({ ms }) => {
    const until = performance.now() + ms;
    while (performance.now() < until) {}
    return true;
  },
  close: async () => {
    await duties.stop();
    await store.close();
    locks.close();
    return true;
  },
  // A clean shutdown that leaves the exit to Node (carry 29): stdin no longer keeps the process alive, so once the
  // duties, the store and the locks are closed it exits on its own. The duties' stop took this long (ms).
  shutdown: async () => {
    commands.close();
    process.stdin.destroy();
    const t0 = performance.now();
    await duties.stop();
    const took = performance.now() - t0;
    await store.close();
    locks.close();
    return took;
  },
};
const commands = createInterface({ input: process.stdin });
commands.on('line', async (line) => {
  const { id, op, ...args } = JSON.parse(line);
  try {
    send({ id, ok: true, value: (await ops[op](args)) ?? null });
    if (op === 'close') process.exit(0);
  } catch (error) {
    send({ id, ok: false, error: String(error?.message ?? error) });
  }
});
send({ ready: true, pid: process.pid, writer: store.writerNumber });
`;

interface DutyState {
  readonly held: boolean;
  readonly lockHeld: boolean;
  readonly epoch: number;
  readonly takeovers: number;
}
interface State {
  readonly duties: Readonly<Record<string, DutyState>>;
  readonly logs: readonly string[];
  /** The longest the copy's main thread has stood still since its duties started, ms. */
  readonly stillMs: number;
}
interface CopyConfig {
  readonly names?: readonly Name[];
  readonly slowStartMs?: Partial<Record<Name, number>>;
  readonly failTouch?: boolean;
  readonly startAt?: number;
  /** Other timings than the 1:5 ones (carry 27: beats and retries a minute apart). */
  readonly heartbeatMs?: number;
  readonly retryMs?: number;
  readonly livenessMs?: number;
  /** Carry 29: the sweep duty is `createSweepDuty`'s, around a sweep that never settles, with this bound. */
  readonly stalledSweepMs?: number;
}

const roots: string[] = [];
const procs: CopyProcess[] = [];

afterEach(async () => {
  for (const proc of procs.splice(0)) {
    proc.signal('SIGCONT');
    await proc.kill().catch(() => undefined);
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Deployment {
  readonly journalDir: string;
  start(config?: CopyConfig): Promise<CopyProcess>;
}

function deployment(): Deployment {
  const root = mkdtempSync(join(tmpdir(), 'mcpack-mc-dr-'));
  roots.push(root);
  const script = join(root, 'copy.mjs');
  writeFileSync(script, CHILD);
  const journalDir = join(root, 'journal');
  let n = 0;
  return {
    journalDir,
    async start(config = {}) {
      n += 1;
      const file = join(root, `copy-${n}.json`);
      const names = config.names ?? ALL;
      writeFileSync(file, JSON.stringify({ dist: pathToFileURL(DIST).href, journalDir, heartbeatMs: HB, livenessMs: LIVENESS, retryMs: RETRY, ...config, names }));
      const proc = await CopyProcess.attach(spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, file], { stdio: ['pipe', 'pipe', 'pipe'] }));
      procs.push(proc);
      return proc;
    },
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const state = (proc: CopyProcess): Promise<State> => proc.request<State>('state');
const holdsAll = (s: State, names: readonly string[] = ALL): boolean => names.every((name) => s.duties[name]!.held);
const holdsNone = (s: State, names: readonly string[] = ALL): boolean => names.every((name) => !s.duties[name]!.held);

/** Milliseconds until `check` passes on `proc`'s state (polled every 25 ms), or rejects after `limitMs`. */
async function until(proc: CopyProcess, check: (s: State) => boolean, limitMs: number): Promise<number> {
  const t0 = performance.now();
  for (;;) {
    if (check(await state(proc))) return performance.now() - t0;
    if (performance.now() - t0 > limitMs) throw new Error(`not within ${limitMs} ms: ${JSON.stringify((await state(proc)).duties)}`);
    await sleep(25);
  }
}

/** Samples every copy's state for `ms`; the duties held by two copies at once in any sample, and every sample. */
async function watchOverlap(copies: readonly CopyProcess[], ms: number): Promise<{ readonly overlaps: string[]; readonly last: State[] }> {
  const overlaps = new Set<string>();
  let last: State[] = [];
  const t0 = performance.now();
  while (performance.now() - t0 < ms) {
    last = await Promise.all(copies.map(state));
    for (const name of Object.keys(last[0]!.duties)) if (last.filter((s) => s.duties[name]!.held).length > 1) overlaps.add(name);
    await sleep(40);
  }
  return { overlaps: [...overlaps], last };
}

const takeovers = (s: State): number => Object.values(s.duties).reduce((sum, d) => sum + d.takeovers, 0);

describe('handing duties over between real copies (19-FIX-duties)', () => {
  it('C1: three copies starting at once, on a fresh journal, after a clean stop and after all were killed: one holder per duty, no takeover', async () => {
    let d = deployment();
    for (const phase of ['fresh', 'after a clean stop', 'after all were killed'] as const) {
      // A machine that stalls a holder past the liveness timeout may see it taken over, and rightly. So a phase
      // that fails while some copy stood still that long says nothing: it is run again, at most 3 times in all.
      for (let attempt = 1; ; attempt += 1) {
        const startAt = Date.now() + 1_500;
        const copies = await Promise.all([1, 2, 3].map(() => d.start({ startAt })));
        await sleep(Math.max(0, startAt - Date.now()));
        try {
          // Long enough for a takeover to show.
          const { overlaps, last } = await watchOverlap(copies, 2 * LIVENESS + RETRY);
          expect({ phase, overlaps }).toEqual({ phase, overlaps: [] });
          expect(last.map(takeovers)).toEqual([0, 0, 0]);
          for (const name of ALL) expect(last.filter((s) => s.duties[name]!.held)).toHaveLength(1);
        } catch (error) {
          const stillMs = Math.max(...(await Promise.all(copies.map(state))).map((s) => s.stillMs));
          if (stillMs < LIVENESS - HB) throw error;
          if (attempt === 3) {
            throw new Error(`${phase}: no clean run in 3, the machine stalled (a copy stood still for ${Math.round(stillMs)} ms in the last)`, { cause: error });
          }
          for (const proc of copies) await proc.kill();
          // A fresh journal, left as the phase before leaves it.
          d = deployment();
          if (phase !== 'fresh') {
            const before = await d.start();
            await until(before, holdsAll, 3 * LIVENESS);
            if (phase === 'after a clean stop') await before.close();
            else await before.kill();
          }
          continue;
        }
        if (phase === 'fresh') for (const proc of copies) await proc.close();
        else for (const proc of copies) await proc.kill();
        break;
      }
    }
  }, 180_000);

  it('I-3: a copy whose first round waits on a duty that starts slowly (twice the liveness timeout) keeps beating; the standby beside it takes nothing over', async () => {
    const d = deployment();
    const names = ['drain', 'sweep', 'events'] as const;
    const a = await d.start({ names, slowStartMs: { events: 2 * LIVENESS } });
    await until(a, (s) => holdsAll(s, names), 5_000);
    const b = await d.start({ names });
    const { overlaps, last } = await watchOverlap([a, b], 2 * LIVENESS + RETRY);
    expect(overlaps).toEqual([]);
    expect(takeovers(last[1]!)).toBe(0);
    expect(holdsAll(last[0]!, names)).toBe(true);
  }, 60_000);

  it('C2: the holder killed at a random moment, three times: the standby holds every duty within a retry plus two beats of watching, with no takeover', async () => {
    const times: number[] = [];
    for (let trial = 0; trial < 3; trial += 1) {
      const d = deployment();
      const a = await d.start();
      await until(a, holdsAll, 5_000);
      const b = await d.start();
      await sleep(500 + Math.floor(Math.random() * RETRY));
      await a.kill();
      times.push(await until(b, holdsAll, 5_000));
      const s = await state(b);
      expect(takeovers(s)).toBe(0);
      expect(ALL.every((name) => s.duties[name]!.lockHeld)).toBe(true);
    }
    for (const ms of times) expect(ms).toBeLessThan(RETRY + 2 * HB + 700);
  }, 60_000);

  it('C2: the holder SIGSTOPped: the standby takes every duty over about the liveness timeout after its last beat; after SIGCONT it gives them up, and the locks follow', async () => {
    const d = deployment();
    const a = await d.start();
    await until(a, holdsAll, 5_000);
    const b = await d.start();
    await sleep(700);
    a.signal('SIGSTOP');
    const took = await until(b, holdsAll, 3 * LIVENESS);
    expect(took).toBeGreaterThanOrEqual(LIVENESS - HB - 50);
    expect(took).toBeLessThan(LIVENESS + 2 * HB + 700);
    const epochs = (await state(b)).duties;
    a.signal('SIGCONT');
    await until(a, holdsNone, RETRY + 1_000);
    await until(b, (s) => ALL.every((name) => s.duties[name]!.lockHeld), 2 * HB + 1_000);
    const after = await state(b);
    for (const name of ALL) expect(after.duties[name]!.epoch).toBe(epochs[name]!.epoch);
    expect(after.logs.filter((line) => line.startsWith('MCPack: took over the '))).toHaveLength(ALL.length);
    expect((await state(a)).logs.filter((line) => line.startsWith('MCPack: lost the '))).toHaveLength(ALL.length);
  }, 60_000);

  for (const third of ['started at once', 'watching for a while'] as const) {
    it(`I-4 (T2b): a paused holder taken over, then killed: a third copy ${third} leaves every duty to the live takeover holder, which takes the locks`, async () => {
      const d = deployment();
      const a = await d.start();
      await until(a, holdsAll, 5_000);
      const b = await d.start();
      await sleep(500);
      a.signal('SIGSTOP');
      await until(b, holdsAll, 3 * LIVENESS);
      const c0 = third === 'watching for a while' ? await d.start() : undefined;
      if (c0 !== undefined) await sleep(2 * RETRY);
      const epochs = (await state(b)).duties;
      await a.kill();
      const c = c0 ?? (await d.start());
      const { overlaps, last } = await watchOverlap([b, c], 3 * RETRY);
      expect(overlaps).toEqual([]);
      expect(holdsNone(last[1]!)).toBe(true);
      for (const name of ALL) {
        expect(last[0]!.duties[name]).toMatchObject({ held: true, lockHeld: true, epoch: epochs[name]!.epoch });
        expect(last[1]!.duties[name]!.epoch).toBe(epochs[name]!.epoch);
      }
    }, 60_000);
  }

  it('I-8 (T2d case 2): heartbeat files a clean stop left at 0 that no copy can write: no takeover and no ping-pong over four liveness timeouts; one line per duty', async () => {
    const d = deployment();
    const first = await d.start();
    await until(first, holdsAll, 5_000);
    await first.close();
    const a = await d.start({ failTouch: true });
    await until(a, holdsAll, 5_000);
    const b = await d.start({ failTouch: true });
    const { overlaps, last } = await watchOverlap([a, b], 4 * LIVENESS);
    expect(overlaps).toEqual([]);
    expect(holdsAll(last[0]!)).toBe(true);
    expect(takeovers(last[1]!)).toBe(0);
    // Each copy logs each duty's heartbeat once: the holder at its beats, the standby at its takeover tries.
    for (const s of last) {
      for (const name of ALL) expect(s.logs.filter((line) => line.startsWith(`MCPack: the ${name} duty's heartbeat file can't be written (EACCES).`))).toHaveLength(1);
    }
  }, 60_000);

  it('NEW-1: duties split across two copies; one compacts; the other\'s sweep, drain and events keep committing under their fences, renewed within a beat or a retry', async () => {
    const d = deployment();
    const names = ['sweep', 'drain', 'events'] as const;
    const a = await d.start({ names: ['compaction'] });
    await until(a, (s) => holdsAll(s, ['compaction']), 5_000);
    const b = await d.start({ names });
    await until(b, (s) => holdsAll(s, names), 5_000);
    const epochs = (await state(b)).duties;
    for (const name of names) expect(await b.request('fenced', { name })).toBe(true);
    // A compacts: B reads the restated journal, where each of its duty records has a new version.
    await b.request('fill', { n: 10 });
    await a.request('fill', { n: 10 });
    expect(await a.request('compact')).toMatchObject({ done: true });
    expect(await a.request('fenced', { name: 'compaction' })).toBe(true);
    const t0 = performance.now();
    for (const name of names) {
      while ((await b.request('fenced', { name })) !== true) {
        if (performance.now() - t0 > RETRY + 2 * HB + 1_000) throw new Error(`${name}: B's fenced commits still refused`);
        await sleep(25);
      }
    }
    expect(performance.now() - t0).toBeLessThan(RETRY + 2 * HB + 1_000);
    for (let i = 0; i < 5; i += 1) for (const name of names) expect(await b.request('fenced', { name })).toBe(true);
    const after = await state(b);
    for (const name of names) expect(after.duties[name]).toMatchObject({ held: true, takeovers: 0, epoch: epochs[name]!.epoch });
    const warnings = after.logs.filter((line) => line.includes('fence went stale while this copy held it'));
    expect(warnings.length).toBeLessThanOrEqual(names.length);
    expect((await state(a)).logs.filter((line) => line.includes('fence went stale'))).toEqual([]);
  }, 60_000);

  it('carry 27: duties split across two copies, beats and retries a minute apart; one compacts; each refused commit the other reports renews that duty\'s fence at once, so its next commit goes through; one warning per duty', async () => {
    const d = deployment();
    const far = { heartbeatMs: 60_000, retryMs: 60_000, livenessMs: 180_000 };
    const names = ['sweep', 'drain', 'events'] as const;
    const a = await d.start({ names: ['compaction'], ...far });
    await until(a, (s) => holdsAll(s, ['compaction']), 5_000);
    const b = await d.start({ names, ...far });
    await until(b, (s) => holdsAll(s, names), 5_000);
    const epochs = (await state(b)).duties;
    for (const name of names) expect(await b.request('fenced', { name })).toBe(true);
    // A compacts: B reads the restated journal at its next commit, refused on each duty's fence.
    await b.request('fill', { n: 10 });
    await a.request('fill', { n: 10 });
    expect(await a.request('compact')).toMatchObject({ done: true });
    for (const name of names) expect({ name, results: await b.request('fencedReported', { name }) }).toEqual({ name, results: [false, true] });
    for (const name of names) expect(await b.request('fenced', { name })).toBe(true);
    const after = await state(b);
    for (const name of names) expect(after.duties[name]).toMatchObject({ held: true, takeovers: 0, epoch: epochs[name]!.epoch });
    const warnings = after.logs.filter((line) => line.includes('fence went stale while this copy held it'));
    expect(names.map((name) => warnings.filter((line) => line.includes(`the ${name} duty's fence`)).length)).toEqual([1, 1, 1]);
    expect(warnings).toHaveLength(names.length);
    expect((await state(a)).logs).toEqual([]);
  }, 60_000);

  it('carry 29 (R-1): a clean shutdown while the sweep waits on a promise no handle keeps alive: the sweep duty\'s stop settles at its bound, and the copy then exits normally', async () => {
    const d = deployment();
    const bound = 1_500;
    const a = await d.start({ names: ['sweep'], stalledSweepMs: bound });
    await until(a, (s) => holdsAll(s, ['sweep']), 5_000);
    // Before the fix the bound's timer was unref'd: nothing kept the process alive, and it exited before answering.
    const took = await a.request<number>('shutdown');
    // The child times the shutdown on another clock than the sweep's timer, which can fire a little early by it.
    expect(took).toBeGreaterThanOrEqual(bound - 100);
    expect(await a.exited).toEqual({ code: 0, signal: null });
  }, 60_000);

  it('I-6: a 15 s backward step (scaled) of the standby\'s wall clock while the holder is stopped doesn\'t delay the takeover', async () => {
    const d = deployment();
    const a = await d.start({ names: ['drain'] });
    await until(a, (s) => holdsAll(s, ['drain']), 5_000);
    const b = await d.start({ names: ['drain'] });
    await sleep(700);
    a.signal('SIGSTOP');
    const t0 = performance.now();
    await sleep(LIVENESS / 2);
    await b.request('stepWall', { deltaMs: -LIVENESS });
    await until(b, (s) => holdsAll(s, ['drain']), 4 * LIVENESS);
    expect(performance.now() - t0).toBeLessThan(LIVENESS + 2 * HB + 700);
  }, 60_000);

  it('I-6: a 20 s forward step (scaled) of the standby\'s wall clock while the holder stalls for 60% of the liveness timeout causes no takeover', async () => {
    const d = deployment();
    const a = await d.start({ names: ['drain'] });
    await until(a, (s) => holdsAll(s, ['drain']), 5_000);
    const b = await d.start({ names: ['drain'] });
    await sleep(RETRY + 300);
    const stalled = a.request('block', { ms: 0.6 * LIVENESS });
    await sleep(2 * HB);
    await b.request('stepWall', { deltaMs: 4_000 });
    await stalled;
    const { overlaps, last } = await watchOverlap([a, b], 2 * RETRY);
    expect(overlaps).toEqual([]);
    expect(takeovers(last[1]!)).toBe(0);
    expect(holdsAll(last[0]!, ['drain'])).toBe(true);
  }, 60_000);
});
