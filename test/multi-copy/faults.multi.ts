/**
 * Faults with several real copies (plan 19-08 Task 2; ADR-001 §4.4, §4.5,
 * §4.7 items 5–7, §4.8, §7 T-M3, T-M7, T-J1, T-J3, T-D2).
 *
 * - T-M3: a writer killed by `SIGKILL` in the middle of a batch while the
 *   copies keep writing: the next writer quarantines the torn tail, writes a
 *   `gap` record, and nothing the copies wrote is lost.
 * - T-M7: `SIGSTOP` the write-lock holder: the other copy refuses gated calls
 *   once the durable-wait timeout passes; `SIGCONT` recovers.
 * - T-J1: a state record with a valid CRC and no valid chain link (approving
 *   a hold; refilling a plan) is refused in catch-up and at recovery; nothing
 *   runs.
 * - T-J3: a correctly chained batch under a running copy's writer number puts
 *   that copy in the failed state; the same under a forged new writer record
 *   is accepted (the residual of ADR-001 §8 decision 11).
 * - T-D2: `fsync` fails with `EIO` at the system-call level (the LD_PRELOAD
 *   shim, `test/support/fsync-eio.c`; Linux with a C compiler, else skipped
 *   with the reason): the failing copy stays alive, keeps the lock and
 *   acknowledges nothing; the other copy refuses after the timeout; after a
 *   restart the journal verifies, batch N kept.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createFileOps } from '../../src/journal/fileops.js';
import type { JournalRecord } from '../../src/journal/format.js';
import { probeExclusiveInChild } from '../../src/journal/locks.js';
import { inspectJournal } from '../../src/journal/recover.js';
import { copyDeployment, startLockHelper } from '../support/copy-runner.js';
import type { CallAnswer, CopyDeployment, CopyProcess } from '../support/copy-runner.js';
import { writerRecord } from '../support/journal-builder.js';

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
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-mc-f-'));
  roots.push(dir);
  return dir;
}

async function copies(d: CopyDeployment, n: number): Promise<CopyProcess[]> {
  const started = await d.startMany(n);
  procs.push(...started);
  return started;
}

async function helper(d: CopyDeployment): Promise<CopyProcess> {
  const proc = await startLockHelper(d.root);
  procs.push(proc);
  await proc.request('open', { dir: d.journalDir });
  return proc;
}

async function records(d: CopyDeployment): Promise<JournalRecord[]> {
  const out: JournalRecord[] = [];
  const report = await inspectJournal(d.journalPath, createFileOps(), { onBatch: (batch) => void out.push(...batch.records) });
  expect(report.damage, report.message ?? '').toBeNull();
  return out;
}

const note = (proc: CopyProcess): Promise<CallAnswer> => proc.request<CallAnswer>('call', { tool: 'note', args: {} });

/** Keeps `proc` writing (bursts of notes) until `stop()`; resolves with every answer. */
function keepWriting(proc: CopyProcess): { stop(): Promise<CallAnswer[]> } {
  let going = true;
  const answers: CallAnswer[] = [];
  const loop = (async () => {
    while (going) answers.push(...(await proc.request<CallAnswer[]>('burst', { tool: 'note', args: {}, n: 8 })));
  })();
  return {
    async stop() {
      going = false;
      await loop;
      return answers;
    },
  };
}

/** The fsync shim, built once into the system temp directory (CI builds it there first), or why not. */
const SHIM = join(tmpdir(), 'mcpack-fsync-eio.so');
function shimSkipReason(): string | undefined {
  if (process.platform !== 'linux') return 'the fsync shim is Linux-only (LD_PRELOAD, /proc/self/fd)';
  if (existsSync(SHIM)) return undefined;
  const source = fileURLToPath(new URL('../support/fsync-eio.c', import.meta.url));
  const built = spawnSync('cc', ['-shared', '-fPIC', '-O2', '-o', SHIM, source, '-ldl'], { stdio: 'ignore' });
  if (built.error !== undefined || built.status !== 0) return 'no C compiler to build the fsync shim (CI builds it)';
  return undefined;
}

describe('faults with several copies', () => {
  it(
    'T-M3: a writer killed mid-batch while others write: the next writer quarantines the tail, writes a gap record, and nothing else is lost',
    async () => {
      const d = copyDeployment(root());
      const [b, c] = await copies(d, 2);
      const loads = [keepWriting(b!), keepWriting(c!)];
      // The dying writer: it takes the write lock between their batches, writes part of a batch, and is killed.
      const dying = await helper(d);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await dying.request('hold', { dir: d.journalDir, name: 'write', mode: 'exclusive' });
      const headBefore = await dying.request<number>('tear', { dir: d.journalDir });
      await dying.kill();
      await new Promise((resolve) => setTimeout(resolve, 500));
      const answers = (await Promise.all(loads.map((l) => l.stop()))).flat();
      expect(answers.length).toBeGreaterThan(0);
      expect(answers.filter((a) => a.isError)).toEqual([]);
      // Closed cleanly, so every deferred completion is on disk.
      await Promise.all([b!.close(), c!.close()]);
      const all = await records(d);
      const gaps = all.filter((r) => r.kind === 'evidence' && r.record.phase === 'gap');
      expect(gaps).toHaveLength(1);
      expect(gaps[0]).toMatchObject({ record: { cause: 'torn_tail', lastGoodSeq: headBefore } });
      expect(readdirSync(join(d.journalDir, 'quarantine'))).toEqual([expect.stringMatching(new RegExp(`^torn-${headBefore + 1}-\\d+\\.bin$`))]);
      // Every call that answered is in the journal: one completed record each.
      const completed = all.filter((r) => r.kind === 'evidence' && r.record.phase === 'completed');
      expect(completed.length).toBeGreaterThanOrEqual(answers.length);
    },
    60_000,
  );

  it(
    'T-M7: SIGSTOP the write-lock holder: the other copy refuses gated calls once the durable-wait timeout passes; SIGCONT recovers',
    async () => {
      const d = copyDeployment(root(), { durableWaitTimeoutMs: 500 });
      const [holder, other] = await copies(d, 2);
      const load = keepWriting(holder!);
      const lockFile = join(d.journalDir, 'locks', 'write.lock');
      // Stop the holder inside its hold: its next fsync of the journal waits, mid-flush and holding the write lock,
      // and the request answers once it does. (Stopping it at a moment the lock probe found busy wasn't enough: the
      // probe can't tell which copy holds the lock, and when it had caught the other copy's own flush, that copy
      // then took the lock and its call ran.)
      await holder!.request('holdFsync');
      holder!.signal('SIGSTOP');
      expect(await probeExclusiveInChild(lockFile)).toBe('blocked');
      const start = performance.now();
      const refused = await note(other!);
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(/^Refused\. \(decision dec_/);
      expect(performance.now() - start).toBeGreaterThanOrEqual(450);
      holder!.signal('SIGCONT');
      expect(await holder!.request('releaseFsync')).toBe(true);
      await load.stop();
      expect((await note(other!)).isError).toBe(false);
      await records(d);
    },
    60_000,
  );

  for (const target of ['hold', 'plan'] as const) {
    it(
      `T-J1: a forged line with a valid CRC and no valid chain link (${target === 'hold' ? 'approving a hold' : 'refilling a plan'}) is refused in catch-up and at recovery, and nothing runs`,
      async () => {
        const d = copyDeployment(root());
        const [a, b] = await copies(d, 2);
        const plan = await a!.request<{ plan_handle: string }>('declare', { tool: 'refund', calls: 1 });
        const answer = await a!.request<CallAnswer>('call', { tool: 'refund', args: { amount: 150, plan_handle: plan.plan_handle } });
        const holdId = (JSON.parse(answer.text) as { hold_id: string }).hold_id;
        const key =
          target === 'hold'
            ? await a!.request<string>('holdKey', { holdId })
            : await a!.request<string>('planKey', { handle: plan.plan_handle });
        const forger = await helper(d);
        await forger.request('hold', { dir: d.journalDir, name: 'write', mode: 'exclusive' });
        await forger.request('forge', { dir: d.journalDir, key, value: target === 'hold' ? { status: 'approved' } : { used: {} } });
        await forger.request('release', { dir: d.journalDir, name: 'write' });
        // Both copies refuse it when they catch up: the failed state, gated calls refused.
        await Promise.all([a!.request('catchUp'), b!.request('catchUp')]);
        for (const proc of [a!, b!]) {
          const refused = await proc.request<CallAnswer>('call', { tool: 'refund', args: { amount: 5, plan_handle: plan.plan_handle } });
          expect(refused.isError).toBe(true);
          expect(proc.stderr).toContain('catch-up found the journal damaged');
        }
        expect(d.effects('refund')).toEqual([]);
        // At recovery too: a new copy refuses to start.
        await Promise.all([a!.kill(), b!.kill(), forger.kill()]);
        await expect(d.start()).rejects.toThrow(/the journal is damaged/);
      },
      60_000,
    );
  }

  it(
    "T-J3: a correctly chained batch under a running copy's writer number puts that copy in the failed state; the other copy accepts it",
    async () => {
      const d = copyDeployment(root());
      const [a, b] = await copies(d, 2);
      const rogue = await helper(d);
      await rogue.request('hold', { dir: d.journalDir, name: 'write', mode: 'exclusive' });
      expect(await rogue.request('impersonate', { dir: d.journalDir, writer: a!.writer, records: [{ kind: 'state', key: 'x/forged', value: 1 }] })).toBe('done');
      await rogue.request('release', { dir: d.journalDir, name: 'write' });
      await Promise.all([a!.request('catchUp'), b!.request('catchUp')]);
      // a knows it didn't write it: the failed state (and it keeps the write lock, so the deployment fails closed).
      expect((await note(a!)).isError).toBe(true);
      expect(a!.stderr).toContain(`writer number ${a!.writer}`);
      expect((await a!.request<{ state: string }>('metrics')).state).toBe('failed');
      // b can't tell it from a's own batch.
      expect((await b!.request<{ state: string }>('metrics')).state).toBe('ok');
      expect(b!.stderr).not.toContain('stopped writing');
      await records(d);
    },
    60_000,
  );

  it(
    'T-J3 (the residual, ADR-001 §8 decision 11): the same batch under a forged new writer record is accepted by every copy',
    async () => {
      const d = copyDeployment(root());
      const [a, b] = await copies(d, 2);
      const rogue = await helper(d);
      await rogue.request('hold', { dir: d.journalDir, name: 'write', mode: 'exclusive' });
      expect(await rogue.request('impersonate', { dir: d.journalDir, writer: 60, records: [{ ...writerRecord(60), generation: null }, { kind: 'state', key: 'x/forged', value: 2 }] })).toBe('done');
      await rogue.request('release', { dir: d.journalDir, name: 'write' });
      for (const proc of [a!, b!]) {
        await proc.request('catchUp');
        expect((await note(proc)).isError).toBe(false);
        expect((await proc.request<{ state: string }>('metrics')).state).toBe('ok');
      }
      await records(d);
    },
    60_000,
  );

  const SHIM_SKIP = shimSkipReason();
  it.skipIf(SHIM_SKIP !== undefined)(
    `T-D2: fsync EIO through the shim: the failing copy stays alive, keeps the lock and acknowledges nothing; the other refuses after the timeout; after a restart batch N is kept and the journal verifies${SHIM_SKIP === undefined ? '' : ` (skipped: ${SHIM_SKIP})`}`,
    async () => {
      const d = copyDeployment(root(), { durableWaitTimeoutMs: 500 });
      const args = join(d.root, 'fsync-eio.args');
      // libuv's io_uring path would bypass libc's fsync, where the shim sits.
      const failing = await d.start({ env: { LD_PRELOAD: SHIM, MCPACK_FSYNC_EIO: args, UV_USE_IO_URING: '0' } });
      procs.push(failing);
      const [other] = await copies(d, 1);
      expect((await note(failing)).isError).toBe(false);
      // Armed: every later fsync of the journal by the failing copy fails.
      writeFileSync(args, `0 ${realpathSync(d.journalPath)}\n`);
      const failed = await note(failing);
      expect(failed.isError).toBe(true);
      expect((await note(failing)).isError).toBe(true);
      // Alive, holding the lock.
      expect(await Promise.race([failing.exited.then(() => 'exited'), new Promise((resolve) => setTimeout(() => resolve('alive'), 200))])).toBe('alive');
      expect(await probeExclusiveInChild(join(d.journalDir, 'locks', 'write.lock'))).toBe('blocked');
      // The other copy waits for the lock, then refuses.
      const start = performance.now();
      expect((await note(other!)).isError).toBe(true);
      expect(performance.now() - start).toBeGreaterThanOrEqual(450);
      // Restart: the failing copy goes; its batch N is complete, so it is kept; the journal verifies.
      await failing.kill();
      const next = await d.start();
      procs.push(next);
      expect((await note(next)).isError).toBe(false);
      await records(d);
    },
    60_000,
  );
});
