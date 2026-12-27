/**
 * Settlements that meet across copies (21B PR 5a; contracts draft 3.4, HU-O9):
 * two copies in processes of their own, one journal, one plan and one rolling
 * cap. Calls that fail together in both all get their usage back, and two
 * copies that keep writing the same plan both get theirs settled. The same
 * within one copy, and what ends a settlement: `test/settlement.test.ts`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createFileOps } from '../../src/journal/fileops.js';
import { inspectJournal } from '../../src/journal/recover.js';
import type { WindowRecord } from '../../src/pipeline/rolling.js';
import type { PlanRecord } from '../../src/plans/plan-store.js';
import { copyDeployment } from '../support/copy-runner.js';
import type { CallAnswer, CopyProcess } from '../support/copy-runner.js';

const procs: CopyProcess[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Completed {
  readonly kind: string;
  readonly phase: string;
  readonly rulesFired: readonly string[];
  readonly decisionId: string;
}

/** Two copies with one plan of `read`, and `n` reads of 3 pages in flight in each. */
async function readsInFlight(n: number) {
  const root = mkdtempSync(join(tmpdir(), 'mcpack-mc-s-'));
  roots.push(root);
  const d = copyDeployment(root, { reads: true });
  const copies = await d.startMany(2);
  procs.push(...copies);
  const { plan_handle } = await copies[0]!.request<{ plan_handle: string }>('declare', { tool: 'read', calls: 1_000_000 });
  const answers = Promise.all(copies.map((c) => c.request<CallAnswer[]>('burst', { tool: 'read', args: { amount: 3, plan_handle }, n })));
  await vi.waitFor(() => expect(d.upstream().filter((line) => line.tool === 'read')).toHaveLength(2 * n), { timeout: 30_000, interval: 20 });
  const [copy] = copies;
  const values = async <T>(prefix: string): Promise<T[]> => (await copy!.request<[string, T][]>('scan', { prefix })).map(([, value]) => value);
  return {
    d,
    copies,
    plan_handle,
    answers: () => answers,
    /** Every read in flight fails now, in both copies. */
    fail: async () => expect(await Promise.all(copies.map((c) => c.request<number>('failReads')))).toEqual([n, n]),
    /** What the plan and the cap still count, the calls not settled, and the decisions recorded as failed. */
    async left() {
      const sum = (buckets: WindowRecord['buckets']) => ({ calls: buckets.reduce((t, b) => t + b[1], 0), measure: buckets.reduce((t, b) => t + b[2], 0) });
      const failed = (await copy!.request<Completed[]>('journal')).filter((r) => r.kind === 'evidence' && r.phase === 'completed' && r.rulesFired[0] === 'quota.failed');
      return {
        plan: (await values<PlanRecord>('plan/')).map((plan) => plan.used['read']),
        cap: (await values<WindowRecord>('rolling/')).map((w) => sum(w.buckets)),
        unsettled: (await values('op/')).length,
        failed: failed.length,
        decisions: new Set(failed.map((r) => r.decisionId)).size,
      };
    },
    async verified() {
      await Promise.all(copies.map((c) => c.close()));
      const report = await inspectJournal(d.journalPath, createFileOps());
      expect(report.damage, report.message ?? '').toBeNull();
    },
  };
}

const NOTHING = { calls: 0, measure: 0 };

it('HU-O9: two copies, 128 calls each, one plan and one rolling cap: all fail at the same instant, and all get their usage back, each with its completed record', async () => {
  const n = 128;
  const t = await readsInFlight(n);
  expect(await t.left()).toMatchObject({ plan: [{ calls: 2 * n, measure: 6 * n }], cap: [{ calls: 2 * n, measure: 6 * n }], unsettled: 2 * n });
  await t.fail();
  for (const answer of (await t.answers()).flat()) expect(answer.text).toContain('store down');
  // The callers have their answers once the releases are queued; the last lands a flush or two later.
  await vi.waitFor(async () => expect(await t.left()).toEqual({ plan: [NOTHING], cap: [NOTHING], unsettled: 0, failed: 2 * n, decisions: 2 * n }), { timeout: 30_000, interval: 100 });
  await t.verified();
}, 120_000);

it('two copies that keep writing one plan both get their failed calls settled while the writing goes on, and nothing is lost or counted twice', async () => {
  const n = 32;
  const t = await readsInFlight(n);
  const flood = { tool: 'read', args: { amount: 0, plan_handle: t.plan_handle }, concurrency: 4 };
  // Waits until each copy's flood has had more calls go through (not refused) than it has now.
  const written = () => Promise.all(t.copies.map((c) => c.request<number>('floodCount')));
  const bothWriteOn = async () => {
    const from = await written();
    await vi.waitFor(async () => (await written()).forEach((count, i) => expect(count).toBeGreaterThan(from[i]! + 4)), { timeout: 30_000, interval: 20 });
  };
  await Promise.all(t.copies.map((c) => c.request('floodStart', flood)));
  // More than the flood's four calls in flight: each copy is writing before anything fails.
  await bothWriteOn();
  await t.fail();
  await vi.waitFor(async () => expect(await t.left()).toMatchObject({ failed: 2 * n, decisions: 2 * n }), { timeout: 30_000, interval: 100 });
  // The flood never paused, and both copies still write once the last settlement is in.
  await bothWriteOn();
  const floods = await Promise.all(t.copies.map((c) => c.request<{ calls: number; refused: number }>('floodStop')));
  // What is left is exactly the reads that succeeded.
  const calls = floods.reduce((sum, f) => sum + f.calls - f.refused, 0);
  await vi.waitFor(async () => expect(await t.left()).toMatchObject({ plan: [{ calls, measure: 0 }], cap: [{ calls, measure: 0 }], unsettled: 0 }), { timeout: 30_000, interval: 100 });
  process.stdout.write(`21B-5a: ${floods.map((f) => `${f.calls} calls (${f.refused} refused)`).join(' and ')} while ${2 * n} settlements were made\n`);
  await t.verified();
}, 120_000);
