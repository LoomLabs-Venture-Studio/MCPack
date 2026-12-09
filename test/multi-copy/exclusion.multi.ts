/**
 * The write lock between real processes (plan 19-08 Task 2; ADR-001 §4.3,
 * §4.7 item 1, §7 T-L1, T-L2, T-L3; red team RT-17).
 *
 * T-L1 runs 200 trials per scenario: six processes open one fresh journal
 * directory at the same instant and each writes batches through the file
 * store; afterwards the journal must verify (every batch whole, sequences
 * continuous, both chains intact) and hold every batch the survivors wrote.
 * Scenarios: a clean start; one holder killed by `SIGKILL` mid-trial; and the
 * workers in separate containers (separate pid namespaces, one shared
 * volume), which needs Docker and the `node:22` image (CI's journal-multi job
 * pulls it; skipped elsewhere, with the reason).
 */
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFileOps } from '../../src/journal/fileops.js';
import type { JournalRecord } from '../../src/journal/format.js';
import { probeExclusiveInChild } from '../../src/journal/locks.js';
import { inspectJournal } from '../../src/journal/recover.js';
import { copyDeployment, REPO, startLockHelper } from '../support/copy-runner.js';
import type { CopyProcess } from '../support/copy-runner.js';

const TRIALS = 200;
const WORKERS = 6;
const BATCHES = 3;

const roots: string[] = [];
const procs: CopyProcess[] = [];

afterEach(async () => {
  for (const proc of procs.splice(0)) {
    proc.signal('SIGCONT');
    await proc.kill().catch(() => undefined);
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-mc-ex-'));
  roots.push(dir);
  return dir;
}

async function helper(at: string, launch?: Parameters<typeof startLockHelper>[1]): Promise<CopyProcess> {
  const proc = await startLockHelper(at, launch);
  procs.push(proc);
  return proc;
}

/** The journal after a trial: whole batches only (a torn tail only at the very end), continuous, chained; its records. */
async function verified(journalPath: string): Promise<JournalRecord[]> {
  const records: JournalRecord[] = [];
  const report = await inspectJournal(journalPath, createFileOps(), { onBatch: (batch) => void records.push(...batch.records) });
  expect(report.damage, report.message ?? '').toBeNull();
  return records;
}

/** What the survivors wrote is all there: every `w/<writer>/<i>` once. */
function expectWrites(records: readonly JournalRecord[], writers: readonly number[]): void {
  const keys = records.flatMap((r) => (r.kind === 'state' ? [r.key] : []));
  for (const writer of writers) {
    for (let i = 0; i < BATCHES; i += 1) expect(keys.filter((k) => k === `w/${writer}/${i}`)).toHaveLength(1);
  }
  expect(new Set(keys).size).toBe(keys.length);
}

/** Docker with the node:22 image, or why not. */
function dockerSkipReason(): string | undefined {
  const probe = spawnSync('docker', ['image', 'inspect', 'node:22'], { stdio: 'ignore' });
  if (probe.error !== undefined) return 'no docker here (CI runs this case)';
  if (probe.status !== 0) return 'no node:22 image (CI pulls it)';
  return undefined;
}
const DOCKER_SKIP = dockerSkipReason();

describe('the write lock between processes', () => {
  it(
    'T-L1: six processes writing at once from a clean start, 200 trials: batches never interleave, sequences stay continuous, the chain verifies',
    async () => {
      const at = root();
      const workers = await Promise.all(Array.from({ length: WORKERS }, () => helper(at)));
      for (let t = 0; t < TRIALS; t += 1) {
        const dir = join(at, `trial-${t}`);
        const writers = await Promise.all(workers.map((w) => w.request<number>('trial', { dir, batches: BATCHES })));
        expect(new Set(writers).size).toBe(WORKERS);
        const records = await verified(join(dir, 'journal'));
        expect(records.filter((r) => r.kind === 'writer')).toHaveLength(WORKERS);
        expectWrites(records, writers);
      }
    },
    600_000,
  );

  it(
    'T-L1: with a holder killed by SIGKILL mid-trial, 200 trials: the survivors write everything, and the journal verifies',
    async () => {
      const at = root();
      const workers = await Promise.all(Array.from({ length: WORKERS }, () => helper(at)));
      for (let t = 0; t < TRIALS; t += 1) {
        const dir = join(at, `trial-${t}`);
        const victim = t % WORKERS;
        const answers = workers.map((w) => w.request<number>('trial', { dir, batches: BATCHES }).then((n) => n, () => null));
        await new Promise((resolve) => setTimeout(resolve, t % 7));
        await workers[victim]!.kill();
        const writers = (await Promise.all(answers)).filter((n): n is number => n !== null);
        expect(writers.length).toBeGreaterThanOrEqual(WORKERS - 1);
        // The next opener repairs whatever the victim left, under the lock; then the journal verifies.
        const after = await helper(at);
        expect(await after.request<number>('trial', { dir, batches: BATCHES })).toBeGreaterThan(0);
        expectWrites(await verified(join(dir, 'journal')), writers);
        workers[victim] = after;
      }
    },
    600_000,
  );

  it.skipIf(DOCKER_SKIP !== undefined)(
    `T-L1: in containers with separate pid namespaces sharing one volume, 200 trials${DOCKER_SKIP === undefined ? '' : ` (skipped: ${DOCKER_SKIP})`}`,
    async () => {
      const at = root();
      const uid = `${process.getuid!()}:${process.getgid!()}`;
      // Each worker in its own node:22 container: its own pid namespace; the repository and the journal root
      // are mounted at the same paths, so the helper's imports and paths are the host's.
      const repo = REPO.replace(/\/$/, '');
      const launch = (script: string, dist: string): ChildProcessWithoutNullStreams =>
        spawn(
          'docker',
          ['run', '--rm', '-i', '--user', uid, '-v', `${repo}:${repo}:ro`, '-v', `${at}:${at}`, 'node:22', 'node', '--disable-warning=ExperimentalWarning', script, dist],
          { stdio: ['pipe', 'pipe', 'pipe'] },
        );
      const workers = await Promise.all(Array.from({ length: WORKERS }, () => helper(at, launch)));
      const pids = new Set(workers.map((w) => w.pid));
      // Separate namespaces: each container's worker sees itself as a low pid; usually all the same one.
      expect(pids.size).toBeLessThan(WORKERS);
      for (let t = 0; t < TRIALS; t += 1) {
        const dir = join(at, `trial-${t}`);
        const writers = await Promise.all(workers.map((w) => w.request<number>('trial', { dir, batches: BATCHES })));
        expect(new Set(writers).size).toBe(WORKERS);
        expectWrites(await verified(join(dir, 'journal')), writers);
      }
    },
    600_000,
  );

  it('T-L1: the lock pitfalls (RT-17): a second opener in the holder process is refused and the lock holds; a presence lock on a new lock file blocks an exclusive attempt', async () => {
    const at = root();
    const dir = join(at, 'journal');
    const holder = await helper(at);
    await holder.request('open', { dir });
    await holder.request('hold', { dir, name: 'write', mode: 'exclusive' });
    expect(await holder.request<string>('reopen', { dir })).toMatch(/already open in this process/);
    expect(await probeExclusiveInChild(join(dir, 'locks', 'write.lock'))).toBe('blocked');
    // A presence lock on a lock database created just now.
    const fresh = join(at, 'fresh');
    const other = await helper(at);
    await other.request('open', { dir: fresh });
    await other.request('hold', { dir: fresh, name: 'presence', mode: 'shared' });
    expect(await probeExclusiveInChild(join(fresh, 'locks', 'presence.lock'))).toBe('blocked');
  });

  it('T-L2: an opener through a symbolic link is refused while the lock is held', async () => {
    const at = root();
    const dir = join(at, 'journal');
    const holder = await helper(at);
    await holder.request('open', { dir });
    await holder.request('hold', { dir, name: 'write', mode: 'exclusive' });
    const link = join(at, 'link');
    symlinkSync(dir, link);
    expect(await probeExclusiveInChild(join(link, 'locks', 'write.lock'))).toBe('blocked');
    await holder.request('release', { dir, name: 'write' });
    expect(await probeExclusiveInChild(join(link, 'locks', 'write.lock'))).toBe('acquired');
  });

  it('T-L3: after kill -9 of the holder, or a refused open, the next process acquires the lock', async () => {
    const at = root();
    const dir = join(at, 'journal');
    const holder = await helper(at);
    await holder.request('open', { dir });
    await holder.request('hold', { dir, name: 'write', mode: 'exclusive' });
    expect(await probeExclusiveInChild(join(dir, 'locks', 'write.lock'))).toBe('blocked');
    await holder.kill();
    expect(await probeExclusiveInChild(join(dir, 'locks', 'write.lock'))).toBe('acquired');

    // A copy refused at startup (a lower generation) leaves no lock behind.
    const d = copyDeployment(root());
    const newer = await d.start({ generation: 2 });
    procs.push(newer);
    await newer.close();
    await expect(d.start({ generation: 1 })).rejects.toThrow(/configuration generation is 1, but the journal's is 2/);
    expect(await probeExclusiveInChild(join(d.journalDir, 'locks', 'write.lock'))).toBe('acquired');
    expect(await probeExclusiveInChild(join(d.journalDir, 'locks', 'presence.lock'))).toBe('acquired');
  });
});
