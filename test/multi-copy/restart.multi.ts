/**
 * Restart and crash forms on the file store, in real processes (19-07 Task 3;
 * ADR-001 §7 T-R1, T-R2; ADR-003 §5.8 H-6, RA-4, RA-5, RA-12(b)): a clean
 * restart or a `kill -9` restores no spent quota and no used approval, and a
 * run whose copy died is never run again.
 *
 * Runs through `npm run test:multi` (vitest.multi.config.ts: 60 s per test;
 * every test here starts several processes). The children run `dist/`, so
 * build first.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { journalDeployment } from '../support/journal-process.js';
import type { JournalDeployment, JournalProcess, RecordSummary } from '../support/journal-process.js';

const roots: string[] = [];
const running: JournalProcess[] = [];

afterEach(async () => {
  for (const proc of running.splice(0)) await proc.kill().catch(() => undefined);
});

afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

async function deployment(): Promise<JournalDeployment> {
  const root = await mkdtemp(join(tmpdir(), 'mcpack-restart-'));
  roots.push(root);
  return journalDeployment(root);
}

async function start(d: JournalDeployment): Promise<JournalProcess> {
  const proc = await d.start();
  running.push(proc);
  return proc;
}

interface CallAnswer {
  readonly isError: boolean;
  readonly text: string;
}

/** Call `refund`; it is held: its hold ID. */
async function held(proc: JournalProcess, invoice: string): Promise<string> {
  const answer = await proc.request<CallAnswer>('call', { tool: 'refund', args: { amount: 5, invoice } });
  const reply = JSON.parse(answer.text) as { status?: string; hold_id?: string };
  expect(reply.status).toBe('held');
  return reply.hold_id!;
}

const effects = (d: JournalDeployment, holdId?: string) => d.upstream().filter((l) => l.kind === 'effect' && (holdId === undefined || l.holdId === holdId));
const seen = (d: JournalDeployment, holdId?: string) => d.upstream().filter((l) => l.kind === 'seen' && (holdId === undefined || l.holdId === holdId));

type HoldState = { readonly status: string; readonly executions: readonly { readonly outcome: string }[] } | null;

/** Wait until the hold's status is `status` (the sweep runs every 200 ms in the child). */
async function waitForHold(proc: JournalProcess, holdId: string, status: string, timeout = 20_000): Promise<HoldState> {
  let state: HoldState = null;
  await vi.waitFor(
    async () => {
      state = await proc.request<HoldState>('hold', { holdId });
      expect(state?.status).toBe(status);
    },
    { timeout, interval: 200 },
  );
  return state;
}

describe('restart and crash forms (file store, real processes)', () => {
  it(
    'T-R1 (= H-6): approve, the call runs, restart cleanly and after kill -9, then approve again and check back: nothing runs a second time; the check-back returns the stored result',
    async () => {
      const d = await deployment();
      const first = await start(d);
      const holdId = await held(first, 'inv-1');
      expect(await first.request('approve', { holdId })).toEqual({ ok: true, status: 'executing' });
      await first.request('runsIdle');
      expect(effects(d, holdId)).toHaveLength(1);
      expect((await first.request<HoldState>('hold', { holdId }))?.status).toBe('completed');

      // A clean restart.
      await first.close();
      const second = await start(d);
      expect(second.writer).toBe(first.writer + 1);
      const again = await second.request<{ ok: boolean }>('approve', { holdId });
      expect(again.ok === false || (again as { status?: string }).status !== 'executing').toBe(true);
      const checked = await second.request<CallAnswer>('call', { tool: 'refund', args: { hold_id: holdId } });
      expect(checked.text).toContain('done refund');
      expect(effects(d, holdId)).toHaveLength(1);

      // A kill -9, then the same.
      await second.kill();
      const third = await start(d);
      const once = await third.request<{ ok: boolean }>('approve', { holdId });
      expect(once.ok === false || (once as { status?: string }).status !== 'executing').toBe(true);
      expect((await third.request<CallAnswer>('call', { tool: 'refund', args: { hold_id: holdId } })).text).toContain('done refund');
      await third.request('runsIdle');
      expect(effects(d, holdId)).toHaveLength(1);
      expect((await third.request<HoldState>('hold', { holdId }))?.status).toBe('completed');
    },
    60_000,
  );

  it(
    'T-R2: open and uncertain reservations survive restarts',
    async () => {
      const d = await deployment();
      const first = await start(d);
      const declared = await first.request<CallAnswer>('call', {
        tool: 'declare_intent',
        args: { goal: 'pay notes', tools: ['pay'], limits: { pay: { max_calls: 10, max_measure: 1000 } }, expires_in_seconds: 3600 },
      });
      const plan = JSON.parse(declared.text) as { status: string; plan_handle: string };
      expect(plan.status).toBe('approved');
      // Uncertain: the upstream never answers within the 200 ms handler timeout.
      await first.request('arm', { point: 'hang' });
      const uncertain = await first.request<CallAnswer>('call', { tool: 'pay', args: { amount: 7, plan_handle: plan.plan_handle } });
      expect(uncertain.text).toMatch(/^Outcome unknown/);
      // Open: the copy dies while the upstream has the call.
      await first.request('arm', { point: 'before-effect' });
      await expect(first.request('call', { tool: 'pay', args: { amount: 11, plan_handle: plan.plan_handle } })).rejects.toThrow(/exited/);
      expect((await first.exited).signal).toBe('SIGKILL');

      const charged = async (proc: JournalProcess): Promise<void> => {
        const ops = (await proc.request<[string, { status: string }][]>('scan', { prefix: 'op/' })).map(([, op]) => op.status).sort();
        expect(ops).toEqual(['reserved', 'uncertain']);
        const plans = await proc.request<[string, { used: { pay?: { calls: number; measure: number } } }][]>('scan', { prefix: 'plan/' });
        expect(plans.map(([, p]) => p.used.pay)).toContainEqual({ calls: 2, measure: 18 });
      };
      const second = await start(d);
      await charged(second);
      await second.close();
      const third = await start(d);
      await charged(third);
      // Nothing ran twice, and the plan's remaining room counts both: 10 calls, 2 used.
      expect(effects(d)).toHaveLength(0);
    },
    60_000,
  );

  it(
    'RA-5 (file-store form): the approval and authorized records are durable before the counting upstream sees the call',
    async () => {
      const d = await deployment();
      const first = await start(d);
      const holdId = await held(first, 'inv-5');
      // The copy dies the moment the upstream sees the call: what the journal holds then is what was durable.
      await first.request('arm', { point: 'before-effect' });
      await expect(first.request('approve', { holdId })).rejects.toThrow(/exited/);
      const [sight] = seen(d, holdId);
      expect(sight).toBeDefined();
      const second = await start(d);
      const records = await second.request<RecordSummary[]>('records');
      const approval = records.find((r) => r.phase === 'approval' && r.holdId === holdId);
      const authorized = records.find((r) => r.phase === 'authorized' && r.holdId === holdId && r.decisionId === sight!.decisionId);
      expect(approval).toBeDefined();
      expect(authorized).toBeDefined();
      // Both were on disk (the store's durable head) when the upstream saw the call.
      expect(approval!.seq).toBeLessThanOrEqual(sight!.durableHead!);
      expect(authorized!.seq).toBeLessThanOrEqual(sight!.durableHead!);
    },
    60_000,
  );

  it(
    'RA-4: the executing copy is killed after the starting batch; at its deadline the hold becomes uncertain, and nothing re-runs',
    async () => {
      const d = await deployment();
      const first = await start(d);
      const holdId = await held(first, 'inv-4');
      await first.request('arm', { point: 'before-effect' });
      await expect(first.request('approve', { holdId })).rejects.toThrow(/exited/);
      expect((await first.exited).signal).toBe('SIGKILL');
      expect(seen(d, holdId)).toHaveLength(1);

      const second = await start(d);
      expect((await second.request<HoldState>('hold', { holdId }))?.status).toBe('executing');
      const state = await waitForHold(second, holdId, 'uncertain');
      expect(state!.executions.map((e) => e.outcome)).toEqual(['uncertain']);
      // Never run again: more sweeps pass, the upstream saw it once and applied nothing.
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(seen(d, holdId)).toHaveLength(1);
      expect(effects(d, holdId)).toHaveLength(0);
      expect((await second.request<HoldState>('hold', { holdId }))?.status).toBe('uncertain');
    },
    60_000,
  );

  it(
    'RA-12(b): kill -9 after the upstream answered and before the completion batch is durable: after the restart the hold is executing, then uncertain at the deadline, never completed without a stored result',
    async () => {
      const d = await deployment();
      const first = await start(d);
      const holdId = await held(first, 'inv-12');
      await first.request('arm', { point: 'after-effect' });
      await expect(first.request('approve', { holdId })).rejects.toThrow(/exited/);
      expect(effects(d, holdId)).toHaveLength(1);

      const second = await start(d);
      expect((await second.request<HoldState>('hold', { holdId }))?.status).toBe('executing');
      const state = await waitForHold(second, holdId, 'uncertain');
      expect(state!.executions.map((e) => e.outcome)).toEqual(['uncertain']);
      // No completion was recorded, so a check-back has no stored result to return.
      const checked = await second.request<CallAnswer>('call', { tool: 'refund', args: { hold_id: holdId } });
      expect(checked.text).not.toContain('done refund');
      const phases = (await second.request<RecordSummary[]>('records')).filter((r) => r.holdId === holdId).map((r) => r.phase);
      expect(phases).not.toContain('completed');
      expect(effects(d, holdId)).toHaveLength(1);
    },
    60_000,
  );
});
