/**
 * Approvals, runs and dead letters across real copies (plan 19-08 Task 2;
 * ADR-003 §5.2 AP-10, §5.8 RA-1 and RA-12, §5.10 RD-7; 18-PHASE-GATE's Phase
 * 19 deferrals).
 *
 * - AP-10 (two copies): two approvers at once through two copies'
 *   `handle.approvals`: one decision, one run. Which guard stops the second
 *   depends on how the two interleave.
 * - RA-1 (cross-copy, one hold): the same with both start batches waiting at
 *   the write lock, so the check under the lock is what stops the second.
 * - RA-1 (cross-copy): copy A spends a plan's last unit while copy B starts an
 *   approved hold's run on it; both batches wait at the write lock (a helper
 *   holds it), so whichever writes second conflicts, reads again and is
 *   refused: B with `over_limits`. Both orders run: the copy that is to lose
 *   is stopped until the other has written. The plan is never overspent.
 * - RD-7 (two copies): two operators re-dispatching one dead letter at once,
 *   through two copies: one new execution.
 * - MC-6 (the Phase 19 form of RA-12): execution 1, dispatched by copy A,
 *   becomes uncertain; an operator re-dispatches through copy B; then A's late
 *   result arrives: it settles execution 1, leaves the hold's status and the
 *   stored request unchanged, and the journal verifies.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFileOps } from '../../src/journal/fileops.js';
import type { JournalRecord } from '../../src/journal/format.js';
import { inspectJournal } from '../../src/journal/recover.js';
import { copyDeployment, startLockHelper, stopOutsideWriteLock } from '../support/copy-runner.js';
import type { CallAnswer, CopyDeployment, CopyProcess } from '../support/copy-runner.js';

const roots: string[] = [];
const procs: CopyProcess[] = [];

afterEach(async () => {
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-mc-ap-'));
  roots.push(dir);
  return dir;
}

type HoldState = { readonly status: string; readonly executions: readonly { readonly id: string; readonly outcome: string }[] } | null;
type Decision = { readonly ok: boolean; readonly status?: string; readonly reason?: string; readonly refusal?: string };

async function copies(d: CopyDeployment, n: number): Promise<CopyProcess[]> {
  const started = await d.startMany(n);
  procs.push(...started);
  return started;
}

async function plan(proc: CopyProcess, calls: number): Promise<string> {
  const declared = await proc.request<{ status: string; plan_handle: string }>('declare', { tool: 'refund', calls });
  expect(declared.status).toBe('approved');
  return declared.plan_handle;
}

/** A refund at or above 100 is held for the finance role: its hold ID. */
async function held(proc: CopyProcess, handle: string, amount = 150): Promise<string> {
  const answer = await proc.request<CallAnswer>('call', { tool: 'refund', args: { amount, plan_handle: handle } });
  const reply = JSON.parse(answer.text) as { status?: string; hold_id?: string };
  expect(reply.status).toBe('held');
  return reply.hold_id!;
}

async function waitForHold(proc: CopyProcess, holdId: string, check: (state: HoldState) => void, timeout = 20_000): Promise<HoldState> {
  let state: HoldState = null;
  await vi.waitFor(
    async () => {
      state = await proc.request<HoldState>('hold', { holdId });
      check(state);
    },
    { timeout, interval: 50 },
  );
  return state;
}

/** Every record on disk; the journal verifies. */
async function journal(d: CopyDeployment): Promise<JournalRecord[]> {
  const records: JournalRecord[] = [];
  const report = await inspectJournal(d.journalPath, createFileOps(), { onBatch: (batch) => void records.push(...batch.records) });
  expect(report.damage, report.message ?? '').toBeNull();
  return records;
}

const phaseFor = (records: readonly JournalRecord[], phase: string, holdId: string) =>
  records.filter((r) => r.kind === 'evidence' && r.record.phase === phase && (r.record as unknown as { holdId?: string }).holdId === holdId);

describe('approvals, runs and dead letters across copies', () => {
  it(
    "AP-10 (two copies): two approvers at once through two copies' handle.approvals record exactly one decision",
    async () => {
      const d = copyDeployment(root());
      const [a, b] = await copies(d, 2);
      const holdId = await held(a!, await plan(a!, 10));
      const answers = await Promise.all([
        a!.request<Decision>('approve', { holdId, as: 'fin1' }),
        b!.request<Decision>('approve', { holdId, as: 'fin2' }),
      ]);
      expect(answers.map((x) => (x.ok ? x.status : x.reason)).sort()).toEqual(['already_decided', 'executing']);
      await Promise.all([a!.request('runsIdle'), b!.request('runsIdle')]);
      await waitForHold(a!, holdId, (s) => expect(s?.status).toBe('completed'));
      expect(d.effects('refund').filter((l) => l.holdId === holdId)).toHaveLength(1);
      // One decision: one approval record that allows; the loser's is a refusal (already decided).
      const approvals = phaseFor(await journal(d), 'approval', holdId).map((r) => r.kind === 'evidence' && r.record);
      expect(approvals.filter((r) => r && (r as unknown as { outcome?: string }).outcome === 'allow')).toHaveLength(1);
      expect(approvals.filter((r) => r && (r as unknown as { outcome?: string }).outcome !== 'allow')).toEqual([
        expect.objectContaining({ outcome: 'deny', rulesFired: ['approval.already_decided'] }),
      ]);
    },
    60_000,
  );

  it(
    "RA-1 (cross-copy): one hold approved through two copies at once, both start batches waiting at the write lock: the second is refused there by the first's batch, and the call runs once",
    async () => {
      const d = copyDeployment(root());
      const [a, b] = await copies(d, 2);
      const lock = await startLockHelper(d.root);
      procs.push(lock);
      await lock.request('open', { dir: d.journalDir });
      const handle = await plan(a!, 10);
      const refusedAtTheLock = async (): Promise<number> => {
        const metrics = await Promise.all([a!, b!].map((proc) => proc.request<{ conflicts: { crossCopy: number } }>('journalMetrics')));
        return metrics.reduce((sum, m) => sum + m.conflicts.crossCopy, 0);
      };
      let raced = 0;
      for (let trial = 0; trial < 10 && raced === 0; trial += 1) {
        const holdId = await held(a!, handle, 150 + trial);
        await b!.request('catchUp');
        const before = await refusedAtTheLock();
        // Neither copy can write, so each reads the hold as pending and queues its own start batch.
        await lock.request('hold', { dir: d.journalDir, name: 'write', mode: 'exclusive' });
        const decisions = Promise.all([
          a!.request<Decision>('approve', { holdId, as: 'fin1' }),
          b!.request<Decision>('approve', { holdId, as: 'fin2' }),
        ]);
        await new Promise((resolve) => setTimeout(resolve, 300));
        await lock.request('release', { dir: d.journalDir, name: 'write' });
        const answers = await decisions;
        await Promise.all([a!.request('runsIdle'), b!.request('runsIdle')]);
        expect(answers.map((x) => (x.ok ? x.status : x.reason)).sort()).toEqual(['already_decided', 'executing']);
        expect(d.effects('refund').filter((l) => l.holdId === holdId)).toHaveLength(1);
        const state = await waitForHold(a!, holdId, (s) => expect(s?.status).toBe('completed'));
        expect(state!.executions).toHaveLength(1);
        // Both batches were queued before either was written: the loser's was refused under the lock, not by an early read.
        if ((await refusedAtTheLock()) > before) raced += 1;
      }
      expect(raced, 'the two start batches never met at the write lock in 10 trials').toBeGreaterThan(0);
      await journal(d);
    },
    120_000,
  );

  it(
    "RA-1 (cross-copy): copy A spends a plan's last unit while copy B starts an approved hold's run on it; the second batch conflicts, re-checks and is refused, B with over_limits",
    async () => {
      const d = copyDeployment(root());
      const [a, b] = await copies(d, 2);
      const crossCopy = async (proc: CopyProcess): Promise<number> =>
        (await proc.request<{ conflicts: { crossCopy: number } }>('journalMetrics')).conflicts.crossCopy;
      // Each copy loses one race. The order is forced: the loser is stopped with its batch waiting at the write lock,
      // so the other copy takes the lock alone.
      for (const loser of [b!, a!]) {
        const deadline = performance.now() + 45_000;
        let met = false;
        while (!met) {
          // One call left on the plan: B's hold waits for it.
          const handle = await plan(a!, 1);
          const holdId = await held(b!, handle);
          await a!.request('catchUp');
          await b!.request('catchUp');
          const before = await crossCopy(loser);
          const requests: { direct?: Promise<CallAnswer>; decision?: Promise<Decision> } = {};
          // A helper holds the write lock while both batches are queued, each read against the same plan version,
          // and until the loser has stopped.
          await stopOutsideWriteLock(loser, d, async () => {
            requests.direct = a!.request<CallAnswer>('call', { tool: 'refund', args: { amount: 5, plan_handle: handle } });
            requests.decision = b!.request<Decision>('approve', { holdId, as: 'fin1' });
            await new Promise((resolve) => setTimeout(resolve, 300));
          });
          try {
            await (loser === b ? requests.direct : requests.decision);
          } finally {
            loser.signal('SIGCONT');
          }
          const [spent, decided] = await Promise.all([requests.direct!, requests.decision!]);
          await Promise.all([a!.request('runsIdle'), b!.request('runsIdle')]);
          const ran = d.effects('refund').filter((l) => l.holdId === holdId).length;
          // Exactly one of them spent the plan's one call: the one that wasn't stopped.
          if (loser === a) {
            expect(decided).toEqual({ ok: true, status: 'executing' });
            expect(ran).toBe(1);
            expect(spent.isError).toBe(true);
            expect(spent.text).toMatch(/^Refused/);
          } else {
            expect(decided).toEqual({ ok: true, status: 'refused', refusal: 'over_limits' });
            expect(ran).toBe(0);
            expect(spent.isError).toBe(false);
          }
          // The loser's batch was queued before the winner's was written, and was refused under the lock.
          met = (await crossCopy(loser)) > before;
          expect(met || performance.now() < deadline, `${loser === a ? 'A' : 'B'}'s batch never met the other's at the write lock`).toBe(true);
        }
      }
      await journal(d);
    },
    120_000,
  );

  it(
    'RD-7 (two copies): two operators re-dispatching one dead letter at once, through two copies, make one new execution',
    async () => {
      const d = copyDeployment(root(), { handlerTimeoutMs: 300 });
      const [a, b] = await copies(d, 2);
      const holdId = await held(a!, await plan(a!, 10));
      await a!.request('arm', { point: 'hang' });
      expect(await a!.request<Decision>('approve', { holdId, as: 'fin1' })).toEqual({ ok: true, status: 'executing' });
      await waitForHold(b!, holdId, (s) => expect(s?.status).toBe('uncertain'));
      await a!.request('arm', { point: null });
      const answers = await Promise.all([
        a!.request<Decision>('act', { holdId, as: 'op1', action: 'redispatch' }),
        b!.request<Decision>('act', { holdId, as: 'op2', action: 'redispatch' }),
      ]);
      expect(answers.map((x) => (x.ok ? x.status : x.reason)).sort()).toEqual(['executing', 'stale_execution']);
      await Promise.all([a!.request('runsIdle'), b!.request('runsIdle')]);
      const state = await waitForHold(a!, holdId, (s) => expect(s?.status).toBe('completed'));
      expect(state!.executions).toHaveLength(2);
      expect(d.effects('refund').filter((l) => l.holdId === holdId)).toHaveLength(1);
      await journal(d);
    },
    60_000,
  );

  it(
    "MC-6: execution 1 dispatched by copy A becomes uncertain, an operator re-dispatches through copy B, then A's late result settles execution 1 and leaves the hold and its request unchanged",
    async () => {
      const d = copyDeployment(root(), { handlerTimeoutMs: 1_500 });
      const [a, b] = await copies(d, 2);
      const holdId = await held(a!, await plan(a!, 10));
      await a!.request('arm', { point: 'late' });
      expect(await a!.request<Decision>('approve', { holdId, as: 'fin1' })).toEqual({ ok: true, status: 'executing' });
      await waitForHold(b!, holdId, (s) => expect(s?.status).toBe('uncertain'));
      // Execution 2 on B also waits, so it is still running when execution 1's late result lands.
      await b!.request('arm', { point: 'late' });
      expect(await b!.request<Decision>('act', { holdId, as: 'op1', action: 'redispatch' })).toMatchObject({ ok: true, status: 'executing' });
      expect(await a!.request<boolean>('release')).toBe(true);
      const state = await waitForHold(b!, holdId, (s) => expect(s?.executions.map((e) => e.outcome)).toEqual(['completed', 'running']), 1_000);
      expect(state!.status).toBe('executing');
      expect(await b!.request<boolean>('request', { holdId })).toBe(true);
      const records = await journal(d);
      expect(phaseFor(records, 'completed', holdId)).toHaveLength(1);
      // Execution 2 then completes the hold, once.
      expect(await b!.request<boolean>('release')).toBe(true);
      await waitForHold(a!, holdId, (s) => expect(s?.status).toBe('completed'));
      expect(d.effects('refund').filter((l) => l.holdId === holdId)).toHaveLength(2);
      await journal(d);
    },
    60_000,
  );
});
