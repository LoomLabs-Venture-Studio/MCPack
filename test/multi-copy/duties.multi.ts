/**
 * Single duties across real copies (plan 19-12 Task 1; ADR-001 §4.7 item 8,
 * §7 T-M6; D-19-21; TM-57, RT-15).
 *
 * - DU-1 (real processes): one holder per duty; every acquisition or
 *   takeover writes a higher epoch.
 * - T-M6: the copy holding every duty is killed, then the next one is
 *   `SIGSTOP`'d. Each time another copy takes every duty within the liveness
 *   timeout plus one retry; after `SIGCONT` the stopped copy gives them up.
 *   Every hold gets one decision and one run; the sink holds each evidence
 *   record once, `checkpoints.jsonl` is one unforked line of checkpoints, and
 *   hold events stay deduplicated by `eventId`.
 *
 * Real processes (`dist/`), real duty timings (1 s heartbeat, 15 s liveness,
 * 5 s retry): the SIGSTOP test gets 120 s. The copy is stopped only while a
 * lock helper holds the journal's write lock (`stopOutsideWriteLock`,
 * 21A-fix6): the duties' holder writes on its own (a checkpoint's anchor up
 * to 5 s after an acknowledgement), and stopped inside one of those flushes
 * it would keep the lock, so no other copy could take a duty over.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApproverClient } from '../../src/approver/client.js';
import { journalSocketPath } from '../../src/approver/listener.js';
import { CheckpointsFileReader } from '../../src/evidence/checkpoint.js';
import { DUTY_LIVENESS_MS, DUTY_NAMES, DUTY_RETRY_MS } from '../../src/journal/duties.js';
import type { DutyName } from '../../src/journal/duties.js';
import type { MCPackMetrics } from '../../src/metrics.js';
import { copyDeployment, stopOutsideWriteLock } from '../support/copy-runner.js';
import type { CallAnswer, CopyDeployment, CopyProcess } from '../support/copy-runner.js';
import { completeLines } from '../support/complete-lines.js';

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
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-mc-du-'));
  roots.push(dir);
  return dir;
}

type Duties = NonNullable<MCPackMetrics['duties']>;

async function start(d: CopyDeployment): Promise<CopyProcess> {
  const proc = await d.start();
  procs.push(proc);
  return proc;
}

const duties = async (proc: CopyProcess): Promise<Duties> => (await proc.request<MCPackMetrics>('metricsAll')).duties!;
const heldAll = (m: Duties): boolean => DUTY_NAMES.every((name) => m[name].held);
const heldNone = (m: Duties): boolean => DUTY_NAMES.every((name) => !m[name].held);

async function heldRefund(proc: CopyProcess): Promise<string> {
  const plan = await proc.request<{ plan_handle: string }>('declare', { tool: 'refund', calls: 10 });
  const answer = await proc.request<CallAnswer>('call', { tool: 'refund', args: { amount: 150, plan_handle: plan.plan_handle } });
  return (JSON.parse(answer.text) as { hold_id: string }).hold_id;
}

/**
 * Approve through `proc` and wait until `observer` reads the run's outcome from the journal. The outcome is a
 * post-dispatch record (`durable: false`): read by another copy, it is on disk, so killing `proc` loses nothing.
 */
async function approveAndRun(proc: CopyProcess, holdId: string, observer: CopyProcess): Promise<void> {
  expect((await proc.request<{ ok: boolean }>('approve', { holdId, as: 'fin1' })).ok).toBe(true);
  await vi.waitFor(async () => expect((await observer.request<{ status: string }>('hold', { holdId }))?.status).toBe('completed'), { timeout: 20_000 });
}

/** Every hold event the subscriber `name` was handed, across copies. */
function deliveredTo(d: CopyDeployment, name: string): { eventId: string; seq: number; holdId: string; type: string }[] {
  const file = join(d.root, `events-${name}.jsonl`);
  if (!existsSync(file)) return [];
  return completeLines(readFileSync(file, 'utf8'))
    .flatMap((l) => (JSON.parse(l) as { events: { eventId: string; seq: number; holdId: string; type: string }[] }).events);
}

/** Milliseconds until `check` passes on `proc`'s duties. */
async function until(proc: CopyProcess, check: (m: Duties) => boolean, timeoutMs: number): Promise<number> {
  const t0 = performance.now();
  await vi.waitFor(async () => expect(check(await duties(proc))).toBe(true), { timeout: timeoutMs, interval: 100 });
  return performance.now() - t0;
}

/** Every evidence record the reference file sink wrote, by `evidenceSeq`. */
function sinkSeqs(d: CopyDeployment): number[] {
  const dir = join(d.journalDir, 'evidence');
  const seqs: number[] = [];
  for (const name of readdirSync(dir).filter((n) => n.startsWith('evidence-')).sort()) {
    for (const line of completeLines(readFileSync(join(dir, name), 'utf8'))) {
      seqs.push((JSON.parse(line) as { evidenceSeq: number }).evidenceSeq);
    }
  }
  return seqs;
}

describe('single duties across copies', () => {
  it(
    'T-M6 and DU-1: the holder killed, then the next one SIGSTOPped: another copy takes every duty within the liveness timeout plus one retry, the stopped one gives them up after SIGCONT, epochs only rise, and holds, sink records, checkpoints and events stay single',
    async () => {
      const d = copyDeployment(root(), {
        approverToken: true,
        deploymentId: 'tm6',
        events: { subscribers: [{ name: 'fin', roles: ['finance'] }] },
      });
      const holdIds: string[] = [];
      const a = await start(d);
      await a.request('listen');
      await until(a, heldAll, 15_000);
      const b = await start(d);
      await b.request('listen');
      // DU-1: one holder per duty.
      expect(heldNone(await duties(b))).toBe(true);
      const epochsA = await duties(a);

      // Work under A.
      holdIds.push(await heldRefund(a));
      await approveAndRun(a, holdIds[0]!, b);

      // 1. Killed: the lock frees, so B takes every duty at its next retry.
      await a.kill();
      const afterKill = await until(b, heldAll, DUTY_LIVENESS_MS + DUTY_RETRY_MS + 5_000);
      expect(afterKill).toBeLessThan(DUTY_LIVENESS_MS + DUTY_RETRY_MS);
      const epochsB = await duties(b);
      for (const name of DUTY_NAMES) expect(epochsB[name].epoch).toBeGreaterThan(epochsA[name].epoch);
      holdIds.push(await heldRefund(b));
      const c = await start(d);
      await approveAndRun(b, holdIds[1]!, c);
      await c.request('listen');
      expect(heldNone(await duties(c))).toBe(true);
      // B is quiet before it stops: its run finished, its drain recorded its position.
      await b.request('runsIdle');
      await new Promise((resolve) => setTimeout(resolve, 2_000));

      // 2. SIGSTOP: B keeps its duty locks; C takes every duty over once B's heartbeat is older than the liveness timeout.
      await stopOutsideWriteLock(b, d);
      const afterStop = await until(c, heldAll, DUTY_LIVENESS_MS + DUTY_RETRY_MS + 10_000);
      expect(afterStop).toBeLessThan(DUTY_LIVENESS_MS + DUTY_RETRY_MS + 3_000);
      const epochsC = await duties(c);
      for (const name of DUTY_NAMES) {
        expect(epochsC[name].epoch).toBeGreaterThan(epochsB[name].epoch);
        expect(epochsC[name].takeovers).toBe(1);
      }
      // The listener moved: once C has replaced B's silent socket, the socket answers through C while B is stopped.
      await vi.waitFor(async () => expect((await c.request<{ active: boolean } | null>('listener'))?.active).toBe(true), { timeout: 10_000, interval: 50 });
      const client = createApproverClient({ socketPath: journalSocketPath(d.journalDir)!, token: readFileSync(d.tokenFile!, 'utf8').trim() });
      holdIds.push(await heldRefund(c));
      const view = await client.getHold(holdIds[2]!);
      expect((await client.decide(holdIds[2]!, { decision: 'approve', statementDigest: view!.statementDigest })).ok).toBe(true);
      await vi.waitFor(async () => expect((await c.request<{ status: string }>('hold', { holdId: holdIds[2] }))?.status).toBe('completed'), { timeout: 20_000 });

      // 3. SIGCONT: B catches up, sees the newer epochs and gives every duty up within one retry interval.
      b.signal('SIGCONT');
      await until(b, heldNone, DUTY_RETRY_MS + 5_000);
      expect(heldAll(await duties(c))).toBe(true);
      // C gets the locks B released, at a heartbeat; nothing changes hands again.
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      const settled = await duties(c);
      for (const name of DUTY_NAMES) expect(settled[name].epoch).toBe(epochsC[name].epoch);
      holdIds.push(await heldRefund(c));
      await approveAndRun(c, holdIds[3]!, b);

      // Every hold's events reach the subscriber before the copies close.
      await vi.waitFor(() => {
        for (const holdId of holdIds) expect(deliveredTo(d, 'fin').filter((e) => e.holdId === holdId && e.type === 'hold.completed')).not.toHaveLength(0);
      }, { timeout: 20_000, interval: 200 });

      // Every hold one decision and one run.
      for (const holdId of holdIds) expect(d.effects('refund').filter((l) => l.holdId === holdId)).toHaveLength(1);
      expect(d.effects('refund')).toHaveLength(holdIds.length);

      // The sink: each evidence record once, contiguous (replays after a takeover were skipped).
      await c.request('close');
      await b.close();
      const seqs = sinkSeqs(d);
      expect(seqs.length).toBeGreaterThan(0);
      expect(seqs).toEqual(seqs.map((_, i) => i + 1));
      // checkpoints.jsonl: every line extends the one before (no fork from two appenders).
      const file = join(d.journalDir, 'evidence', 'checkpoints.jsonl');
      expect(existsSync(file)).toBe(true);
      const reader = new CheckpointsFileReader();
      const lines = completeLines(readFileSync(file, 'utf8'));
      for (const line of lines) expect(reader.line(line)).not.toHaveProperty('problem');
      expect(lines.length).toBeGreaterThan(1);

      // Events: deduplicated by eventId, every hold's creation delivered.
      const delivered = deliveredTo(d, 'fin');
      const byId = new Map<string, string>();
      for (const e of delivered) {
        const shape = `${e.seq}|${e.holdId}|${e.type}`;
        // A redelivery carries the same event under the same ID.
        expect(byId.get(e.eventId) ?? shape).toBe(shape);
        byId.set(e.eventId, shape);
      }
      for (const holdId of holdIds) {
        const types = new Set(delivered.filter((e) => e.holdId === holdId).map((e) => e.type));
        expect([...types].sort()).toEqual(['hold.completed', 'hold.created', 'hold.decided']);
      }
      const perDuty = (m: Duties, name: DutyName): number => m[name].epoch;
      expect(perDuty(settled, 'listener')).toBeGreaterThanOrEqual(3);
    },
    120_000,
  );
});
