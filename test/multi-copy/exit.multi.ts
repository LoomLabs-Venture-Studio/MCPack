/**
 * A copy's program ends while a write of its own still waits for the disk (locks.ts, "The process's end"): no other copy
 * writes before that copy is gone, so the late write never lands on theirs. Real processes, the real locks and a real
 * journal. What doesn't end is real too: each thread of Node's pool opens a FIFO nobody writes to, so the copy's write
 * waits behind them. Runs through `npm run test:multi`; its children run `dist/` (build first).
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lowerGenerationRefusal } from '../../src/journal/file-store.js';
import { endedHoldingLine, probeExclusiveInChild } from '../../src/journal/locks.js';
import { drainingLine, SUPERSEDED_EXIT_CODE } from '../../src/serve.js';
import type { EvidenceRecord } from '../../src/state/store.js';
import { copyDeployment, DIST, freeStuckFiles, journalVerify, makeStuckFiles, REPO, startLockHelper } from '../support/copy-runner.js';
import type { CallAnswer, CopyDeployment, CopyProcess, CopyTweak, StartOptions } from '../support/copy-runner.js';

const deployments: CopyDeployment[] = [];
const procs: CopyProcess[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const d of deployments.splice(0)) freeStuckFiles(d);
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function deployment(): CopyDeployment {
  const root = mkdtempSync(join(tmpdir(), 'mcpack-mc-exit-'));
  roots.push(root);
  const d = copyDeployment(root, { handlerTimeoutMs: 60_000, compactionTimers: false });
  makeStuckFiles(d);
  deployments.push(d);
  return d;
}
async function start(d: CopyDeployment, options: StartOptions = {}): Promise<CopyProcess> {
  const proc = await d.start({ ...options, env: { UV_THREADPOOL_SIZE: '4' } });
  procs.push(proc);
  return proc;
}

const KILLED = { code: null, signal: 'SIGKILL' } as const;
const stuck = (d: CopyDeployment): Promise<void> => vi.waitFor(() => expect(existsSync(join(d.root, 'sticking'))).toBe(true), { timeout: 20_000, interval: 5 });
const served = async (proc: CopyProcess): Promise<boolean> => !(await proc.request<CallAnswer>('call', { tool: 'note', args: {} })).isError;

/** `n` calls that `proc` answers; one it refuses, as while it can't write, is asked again. */
async function serves(proc: CopyProcess, n: number): Promise<void> {
  for (let i = 0; i < n; i += 1) await vi.waitFor(async () => expect(await served(proc)).toBe(true), { timeout: 40_000, interval: 20 });
}

/**
 * `b` serves as soon as it can write. Then `a` has to be gone: what it had under way when its program ended is over, or
 * never began. `end` is how `a` ended, or `'still there'`; `missing` are the answered calls of `note` that aren't in the
 * journal, `answered` of which came before (a refused call may be there all the same).
 */
async function afterwards(d: CopyDeployment, a: Promise<unknown>, b: CopyProcess, answered: number): Promise<{ readonly end: unknown; readonly verify: number; readonly damage: unknown; readonly missing: number }> {
  await serves(b, 1);
  const end = await Promise.race([a, new Promise((resolve) => setTimeout(() => resolve('still there'), 5_000))]);
  await serves(b, 3);
  freeStuckFiles(d);
  await a;
  await serves(b, 3);
  const notes = (await b.request<EvidenceRecord[]>('records')).filter((r) => r.phase === 'authorized' && r.tool?.endsWith('note') === true);
  await b.close();
  const { code, json } = await journalVerify(d.journalDir);
  return { end, verify: code, damage: (json['damage'] as { readonly description: string } | null)?.description ?? null, missing: Math.max(0, answered + 7 - notes.length) };
}
const WHOLE = { end: KILLED, verify: 0, damage: null, missing: 0 };

describe("a program that ends while its copy's write waits for the disk", () => {
  for (const [how, code] of [['handler', 0], ['throw', 1]] as const) {
    it(`${how === 'handler' ? "the documented handler's process.exit() after destroy()" : 'an uncaught error'}: the other copy writes nothing until that process is gone, every answered call is in the journal, and the journal is whole`, async () => {
      const d = deployment();
      const a = await start(d);
      const b = await start(d);
      expect([await served(a), await served(b)]).toEqual([true, true]);
      await a.request('stick');
      const waiting = a.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } }).catch(() => undefined);
      await stuck(d);
      expect(await served(b)).toBe(false);
      await a.request('end', { how });
      expect(await afterwards(d, a.exited, b, 2)).toEqual(WHOLE);
      await waiting;
      expect(d.effects('tip')).toEqual([]);
      expect(a.stderr).toContain(endedHoldingLine(code));
      // Node prints an uncaught error only after the `exit` event.
      if (how === 'throw') expect(a.stderr).toContain('Error: a fault in the program\n    at ');
      await start(d);
    }, 120_000);
  }

  it('a copy that a newer configuration replaced: its own exit (75) is the same', async () => {
    const d = deployment();
    const a = await start(d);
    await a.request('arm', { point: 'late' });
    const late = a.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } }).catch(() => undefined);
    await vi.waitFor(() => expect(d.upstream()).toHaveLength(1), { timeout: 20_000 });
    const b = await start(d, { generation: 2 });
    await a.request('catchUp');
    expect(a.stderr).toContain(drainingLine(2, 1, 1));
    // Its one call answers now, and the record of that waits for the disk.
    await a.request('stick');
    await a.request('release');
    await late;
    await stuck(d);
    expect(await afterwards(d, a.exited, b, 0)).toEqual(WHOLE);
    expect(a.stderr).toContain(endedHoldingLine(SUPERSEDED_EXIT_CODE));
  }, 120_000);

  it('a start that is refused because the disk didn\'t answer, and whose program exits: the same', async () => {
    const d = deployment();
    const account = (name: string, pass?: CopyTweak['pass']): CopyTweak => ({ forwardedEnv: { PATH: '/usr/bin', ACCOUNT: name }, ...(pass === undefined ? {} : { pass }) });
    const old = await start(d, { tweak: account('a') });
    await old.request('declare', { tool: 'refund', calls: 5 });
    await old.close();
    // The start ends the plan made for the other account: that batch waits for the disk, and the start is refused.
    const refused = start(d, { generation: 2, tweak: account('b', { stickAt: 1 }) }).then(() => 'started', (error: Error) => (error.message.includes('(SIGKILL)') ? KILLED : error.message));
    await stuck(d);
    const b = await start(d, { generation: 2, tweak: account('b') });
    expect(await afterwards(d, refused, b, 0)).toEqual(WHOLE);
  }, 120_000);
});

describe('a program that ends while its copy writes nothing keeps its own end', () => {
  it('the documented handler (0), Ctrl-C (SIGINT), process.exit(3), an uncaught error (1) and a refused start (1)', async () => {
    const d = deployment();
    const ended = async (how: (proc: CopyProcess) => unknown): Promise<unknown> => {
      const proc = await start(d, { generation: 2 });
      expect(await served(proc)).toBe(true);
      // Another process has the write lock, so this copy can't be in the middle of a write of its own.
      const other = await startLockHelper(d.root);
      await other.request('open', { dir: d.journalDir });
      await other.request('hold', { dir: d.journalDir, name: 'write', mode: 'exclusive' });
      try {
        await how(proc);
        const end = await proc.exited;
        return { ...end, stderr: proc.stderr.split('\n').filter((line) => /SIGKILL|^Error: /.test(line)) };
      } finally {
        await other.kill();
      }
    };
    expect(await ended((p) => p.request('end', { how: 'handler' }))).toEqual({ code: 0, signal: null, stderr: [] });
    expect(await ended((p) => p.signal('SIGINT'))).toEqual({ code: null, signal: 'SIGINT', stderr: [] });
    expect(await ended((p) => p.request('end', { how: 'exit', code: 3 }))).toEqual({ code: 3, signal: null, stderr: [] });
    expect(await ended((p) => p.request('end', { how: 'throw' }))).toEqual({ code: 1, signal: null, stderr: ['Error: a fault in the program'] });
    const refusal = await start(d, { generation: 1 }).then(() => 'started', (error: Error) => error.message);
    expect(refusal).toContain(lowerGenerationRefusal(1, 2));
    expect(refusal).not.toContain('SIGKILL');
  }, 120_000);
});

// CI's journal-multi job has docker and the image.
describe.skipIf(spawnSync('docker', ['image', 'inspect', 'node:22'], { stdio: 'ignore' }).status !== 0)('a gate that is the first process of its container (PID 1), which no signal of its own ends', () => {
  const containers: string[] = [];
  afterEach(() => {
    for (const name of containers.splice(0)) spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
  });

  /** A copy that is PID 1 of a container of its own, its journal in the container's memory. `preload` runs first in every Node there. */
  async function first(d: CopyDeployment, preload: string): Promise<CopyProcess> {
    const [uid, gid, repo] = [process.getuid!(), process.getgid!(), REPO.replace(/\/$/, '')];
    const name = `mcpack-exit-${process.pid}-${containers.length}-${Math.round(performance.now())}`;
    containers.push(name);
    mkdirSync(d.journalDir, { mode: 0o700 });
    writeFileSync(join(d.root, 'preload.cjs'), preload);
    const options = ['--name', name, '--user', `${uid}:${gid}`, '-v', `${repo}:${repo}:ro`, '-v', `${d.root}:${d.root}`, '--tmpfs', `${d.journalDir}:mode=0700,uid=${uid},gid=${gid}`, '-e', `NODE_OPTIONS=--require=${d.root}/preload.cjs`];
    const proc = await d.start({ launch: (args) => spawn('docker', ['run', '--rm', '-i', ...options, 'node:22', 'node', ...args], { stdio: ['pipe', 'pipe', 'pipe'] }) });
    procs.push(proc);
    expect(proc.pid).toBe(1);
    return proc;
  }
  const said = (proc: CopyProcess): string[] => proc.stderr.split('\n').filter((line) => /PID 1|write lock|preloaded|Warning|trace/.test(line));

  it("ends with its own code although its write waits for the disk: another program takes its place, in which nothing of the gate's environment runs", async () => {
    const d = deployment();
    const proc = await first(d, "if (require('node:worker_threads').isMainThread) console.error('preloaded');");
    await proc.request('stick');
    const waiting = proc.request('call', { tool: 'tip', args: { amount: 1 } }).catch(() => undefined);
    await stuck(d);
    await proc.request('end', { how: 'exit', code: 3 });
    // Left to process.exit() alone, it would wait for the files that don't answer.
    expect(await Promise.race([proc.exited, new Promise((resolve) => setTimeout(() => resolve('still there'), 30_000))])).toEqual({ code: 3, signal: null });
    await waiting;
    expect(said(proc)).toEqual(['preloaded', endedHoldingLine(3, true)]);
  }, 90_000);

  it('on a Node without execve it says at the start what to do, once, and ends as it did', async () => {
    const d = deployment();
    const proc = await first(d, 'process.execve = undefined;');
    expect(said(proc)).toEqual([expect.stringMatching(/^MCPack: warning: the gate is the first process of its container \(PID 1\), and on Node v22\.\d+\.\d+ MCPack can't keep the journal's write lock to the end of a write .* \(docker run --init\), or use Node 22\.15 or later\.$/)]);
    await proc.close();
    expect(await proc.exited).toEqual({ code: 0, signal: null });
    expect(said(proc)).toHaveLength(1);
  }, 90_000);
});

describe("the locks beside the write lock, and a gate outside the main thread", () => {
  /** Runs `source` (`dir` and `load`, for a file of `dist/`, are given) in a process of its own. */
  function program(root: string, source: string): { readonly out: () => string; readonly exited: Promise<{ readonly code: number | null; readonly signal: string | null }> } {
    const script = join(root, 'program.mjs');
    writeFileSync(script, `const dir = process.argv[2]; const load = (path) => import(new URL(path, process.argv[3]).href);\n${source}`);
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, root, pathToFileURL(DIST).href], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, UV_THREADPOOL_SIZE: '4' } });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
    return { out: () => out, exited: new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal }))) };
  }

  it('the presence lock, which the offline commands hold, stays until a stuck process is gone, without a SIGKILL', async () => {
    const d = deployment();
    const p = program(d.root, String.raw`
      import { mkdirSync, open } from 'node:fs';
      const { openJournalLocks } = await load('journal/locks.js');
      mkdirSync(dir + '/locks');
      const locks = await openJournalLocks(dir);
      if (!locks.tryExclusive('presence')) process.exit(1);
      for (let i = 0; i < 4; i += 1) open(dir + '/stuck-' + i, 'r', () => {});
      process.on('exit', () => console.log('exiting'));
      setTimeout(() => process.exit(5), 200);
    `);
    await vi.waitFor(() => expect(p.out()).toContain('exiting'), { timeout: 20_000 });
    const file = join(d.root, 'locks', 'presence.lock');
    // Long enough for what process.exit() does before it waits for the file operations.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(await probeExclusiveInChild(file)).toBe('blocked');
    freeStuckFiles(d);
    expect(await p.exited).toEqual({ code: 5, signal: null });
    expect(await probeExclusiveInChild(file)).toBe('acquired');
  });

  it("in a worker thread, the thread's process.exit() ends the thread alone", async () => {
    const d = deployment();
    const p = program(d.root, String.raw`
      import { mkdirSync } from 'node:fs';
      import { Worker } from 'node:worker_threads';
      mkdirSync(dir + '/locks');
      const gate = async () => {
        const { workerData } = await import('node:worker_threads');
        const { openJournalLocks } = await import(workerData.dist + 'journal/locks.js');
        const { createWriteLock } = await import(workerData.dist + 'journal/wait.js');
        const lock = createWriteLock({ locks: await openJournalLocks(workerData.dir), dir: workerData.dir });
        if (await lock.acquire()) process.exit(4);
      };
      const thread = new Worker('(' + gate + ')()', { eval: true, workerData: { dir, dist: process.argv[3] } });
      thread.on('exit', (code) => { console.log('thread ' + code); });
    `);
    expect(await p.exited).toEqual({ code: 0, signal: null });
    expect(p.out()).toBe('thread 4\n');
  });
});
