/**
 * 22-23: the handover to a newer version, with real processes (ADR-001 §4.7
 * item 13; docs/journal.md, "A newer version beside an older one"). The newer
 * copy is this build with the format raised by one, following the rules for a
 * version that takes the journal over (`newer-build.ts`).
 *
 * - **Nothing is lost or done twice** (`handover-run.ts` counts): a few rounds
 *   with fixed seeds. The long run, more than 100 random moments with a
 *   `SIGKILL` at every step, is made by hand; its numbers are in PR #66.
 * - **An older copy that doesn't leave:** paused, or waiting for a call
 *   without a timeout.
 * - **What is on its way to the disk** when a copy begins to leave: found by
 *   the long run (3 of 88 rounds), here held still.
 *
 * Runs through `npm run test:multi`; its children run `dist/` (build first).
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFileOps } from '../../src/journal/fileops.js';
import { HANDOVER_START_REFUSAL } from '../../src/journal/handover.js';
import { inspectJournal, newerFormatMessage } from '../../src/journal/recover.js';
import { copyDeployment, startLockHelper, stopOutsideWriteLock } from '../support/copy-runner.js';
import type { CallAnswer, CopyDeployment, CopyProcess, StartOptions } from '../support/copy-runner.js';
import { runHandover } from '../support/handover-run.js';
import type { HandoverFault } from '../support/handover-run.js';
import { newerBuildDist, NEWER_FORMAT } from '../support/newer-build.js';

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
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-mc-ho-'));
  roots.push(dir);
  return dir;
}

async function start(d: CopyDeployment, options: StartOptions = {}): Promise<CopyProcess> {
  const proc = await d.start(options);
  procs.push(proc);
  return proc;
}

/** Numbers from 0 to 1 that a seed fixes. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647;
}

const tip = (copy: CopyProcess, amount = 1): Promise<CallAnswer> => copy.request<CallAnswer>('call', { tool: 'tip', args: { amount } });

describe('22-23: a newer version takes the journal over under load', () => {
  it.each<[string, HandoverFault, 1 | 2]>([
    ['two newer copies at once', 'none', 2],
    ['the newer copy killed in the middle of its first batch', 'half', 1],
    ['an older copy killed', 'old', 1],
  ])('%s: every answered call has its records, nothing runs twice or after a refusal, the sink has every record once, and what was held can be approved', async (_what, fault, newer) => {
    const report = await runHandover(root(), { fault, newer, random: seeded(22_23 + newer + fault.length) });
    expect(report.wrong).toEqual([]);
    // The load was there on both sides of the handover, and an older copy left by itself.
    expect(report.answered).toBeGreaterThan(20);
    expect(report.runsOnApproval).toBeGreaterThan(3);
    expect(report.drained).toBeGreaterThan(0);
  }, 180_000);
});

describe("22-23: an older copy that doesn't leave", () => {
  it('paused: the newer copy refuses past its deadline and names the process; the older one wakes up and serves on, and leaves when a newer one waits while it wakes up', async () => {
    const dir = root();
    const d = copyDeployment(dir, { tipCap: 100 });
    const dist = newerBuildDist(dir, { takesOver: true });
    const newerStart = (deadlineMs: number): StartOptions => ({ dist, tweak: { mode: 'enforce', takeOver: { deadlineMs } } });
    const old = await start(d);
    expect(await tip(old)).toMatchObject({ isError: false });
    await stopOutsideWriteLock(old, d);
    await expect(d.start(newerStart(1_500))).rejects.toThrow(`MCPack: older copies of MCPack still run on this journal (pid ${old.pid}). Stop them, then start this version again.`);
    old.signal('SIGCONT');
    expect(await tip(old)).toMatchObject({ isError: false });

    await stopOutsideWriteLock(old, d);
    const waiting = start(d, newerStart(60_000));
    // An older copy started meanwhile refuses, for as long as the newer one waits.
    let refused: string | undefined;
    while (refused === undefined) refused = await d.start().then(async (proc) => (await proc.kill(), undefined), (error: Error) => error.message);
    expect(refused).toContain(HANDOVER_START_REFUSAL);
    old.signal('SIGCONT');
    expect((await old.exited).code).toBe(75);
    expect(await tip(await waiting)).toMatchObject({ isError: false });
    await expect(d.start()).rejects.toThrow(newerFormatMessage(NEWER_FORMAT));
  }, 180_000);

  it('watch mode, a call without a timeout: the older copy takes no new call and stays; the newer one refuses, and serves once the older one is stopped', async () => {
    const dir = root();
    const d = copyDeployment(dir, { tipCap: 100 });
    const dist = newerBuildDist(dir, { takesOver: true });
    const old = await start(d, { tweak: { mode: 'watch' } });
    await old.request('arm', { point: 'hang' });
    void tip(old, 2).catch(() => undefined);
    await expect(d.start({ dist, tweak: { mode: 'watch', takeOver: { deadlineMs: 8_000 } } })).rejects.toThrow(`still run on this journal (pid ${old.pid})`);
    expect(old.stderr).toContain(`this copy (writer ${old.writer}, pid ${old.pid}) stops taking new calls, finishes 1 run in flight, and exits.`);
    // The newer version gave up; this copy doesn't go back.
    expect(await tip(old, 3)).toMatchObject({ isError: true });
    await old.kill();
    const newer = await start(d, { dist, tweak: { mode: 'watch' } });
    expect(await tip(newer, 4)).toMatchObject({ isError: false });
    expect(d.effects('tip').map((line) => line.amount)).toEqual([4]);
  }, 180_000);
});

describe('an older version that is started again after a newer one took the journal over', () => {
  it('refuses with the newer-version text without any lock: another process holds all of them', async () => {
    const dir = root();
    const d = copyDeployment(dir, { tipCap: 100 });
    const newer = await start(d, { dist: newerBuildDist(dir, { takesOver: true }), tweak: { mode: 'enforce' } });
    expect(await tip(newer)).toMatchObject({ isError: false });
    await newer.close();
    const written = readFileSync(d.journalPath);
    const holder = await startLockHelper(d.root);
    procs.push(holder);
    await holder.request('open', { dir: d.journalDir });
    for (const name of ['handover', 'presence', 'write']) await holder.request('hold', { dir: d.journalDir, name, mode: 'exclusive' });
    await expect(d.start()).rejects.toThrow(newerFormatMessage(NEWER_FORMAT));
    expect(readFileSync(d.journalPath)).toEqual(written);
  }, 60_000);
});

describe('22-23: what is on its way to the disk when the drain begins', () => {
  // The tool isn't called yet then: a drain that waits for running tools only would close the journal under it.
  it.each(['a call', 'an approval'] as const)('%s whose record is being flushed runs, is answered and has its final record before the copy exits', async (what) => {
    const d = copyDeployment(root(), { tipCap: 100, durableWaitTimeoutMs: 20_000 });
    const old = await start(d);
    const { plan_handle: planHandle } = await old.request<{ plan_handle: string }>('declare', { tool: 'refund', calls: 10 });
    const holdId = (JSON.parse((await old.request<CallAnswer>('call', { tool: 'refund', args: { amount: 150, plan_handle: planHandle } })).text) as { hold_id: string }).hold_id;
    const newer = await startLockHelper(d.root);
    procs.push(newer);
    await newer.request('open', { dir: d.journalDir });

    const held = old.request('holdFsync');
    const answer = what === 'a call' ? tip(old) : old.request('approve', { holdId, as: 'fin1' });
    await held;
    await newer.request('hold', { dir: d.journalDir, name: 'handover', mode: 'exclusive' });
    await vi.waitFor(() => expect(old.stderr).toContain('is taking over this journal; this copy'), { timeout: 30_000 });
    // Many polls of a drain that finds no tool running.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await old.request('releaseFsync');
    expect(await answer).toMatchObject(what === 'a call' ? { isError: false, text: 'done tip' } : { ok: true, status: 'executing' });
    expect((await old.exited).code).toBe(75);
    expect(d.effects(what === 'a call' ? 'tip' : 'refund')).toHaveLength(1);
    const phases: string[] = [];
    await inspectJournal(d.journalPath, createFileOps(), {
      onBatch: ({ records }) => void phases.push(...records.flatMap((r) => (r.kind === 'evidence' ? [r.record.phase] : []))),
    });
    expect(phases.filter((phase) => phase === 'authorized' || phase === 'completed')).toEqual(['authorized', 'completed']);
  }, 60_000);
});
