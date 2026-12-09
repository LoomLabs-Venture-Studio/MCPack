/**
 * Shared quotas and caps across real copies (plan 19-08 Task 2; ADR-001 §7
 * T-M1; WB's bound from T-M9 as MC-5).
 *
 * T-M1: 2 and 6 copies send concurrent gated calls against one plan with a
 * quota of 10, and against one rolling cap: exactly 10 effects and exactly
 * the cap; every CAS is checked under the write lock after catch-up, so no
 * copy spends what another already spent. MC-5: an idle copy's p99 lock wait,
 * beside a copy kept saturated, stays within one fsync_p99.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFileOps } from '../../src/journal/fileops.js';
import { inspectJournal } from '../../src/journal/recover.js';
import type { MCPackMetrics } from '../../src/metrics.js';
import { copyDeployment } from '../support/copy-runner.js';
import type { CallAnswer, CopyProcess } from '../support/copy-runner.js';

const roots: string[] = [];
const procs: CopyProcess[] = [];

afterEach(async () => {
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-mc-q-'));
  roots.push(dir);
  return dir;
}

async function verifies(journalPath: string): Promise<void> {
  const report = await inspectJournal(journalPath, createFileOps());
  expect(report.damage, report.message ?? '').toBeNull();
  expect(report.tornTail).toBeNull();
}

describe('shared quotas and caps', () => {
  for (const n of [2, 6]) {
    it(
      `T-M1: ${n} copies, one plan with quota 10 and one rolling cap of 7: exactly 10 and 7 effects, and the journal verifies`,
      async () => {
        const d = copyDeployment(root(), { tipCap: 7 });
        const copies = await d.startMany(n);
        procs.push(...copies);
        const plan = await copies[0]!.request<{ status: string; plan_handle: string }>('declare', { tool: 'pay', calls: 10 });
        expect(plan.status).toBe('approved');
        // Every copy at once, more calls than the quota and the cap allow.
        const per = Math.ceil(24 / n);
        const [pays, tips] = await Promise.all([
          Promise.all(copies.map((c) => c.request<CallAnswer[]>('burst', { tool: 'pay', args: { amount: 1, plan_handle: plan.plan_handle }, n: per }))),
          Promise.all(copies.map((c) => c.request<CallAnswer[]>('burst', { tool: 'tip', args: { amount: 1 }, n: per }))),
        ]);
        expect(pays.flat().filter((a) => !a.isError)).toHaveLength(10);
        expect(tips.flat().filter((a) => !a.isError)).toHaveLength(7);
        expect(d.effects('pay')).toHaveLength(10);
        expect(d.effects('tip')).toHaveLength(7);
        // The refused ones got the plan's or the cap's refusal, nothing else.
        for (const answer of [...pays.flat(), ...tips.flat()].filter((a) => a.isError)) expect(answer.text).toMatch(/^Refused/);
        await Promise.all(copies.map((c) => c.close()));
        await verifies(d.journalPath);
      },
      120_000,
    );
  }

  it(
    "MC-5: an idle copy's p99 lock wait, beside a saturated copy, stays within one fsync_p99 (WB's bound)",
    async () => {
      const d = copyDeployment(root(), { fsyncProbe: 'startup' });
      const [busy, idle] = await d.startMany(2);
      procs.push(busy!, idle!);
      let saturating = true;
      const load = (async () => {
        while (saturating) await busy!.request('burst', { tool: 'note', args: {}, n: 32 });
      })();
      // One call every 100 ms on the idle copy, for about 10 s.
      for (let i = 0; i < 100; i += 1) {
        const answer = await idle!.request<CallAnswer>('call', { tool: 'note', args: {} });
        expect(answer.isError).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      saturating = false;
      await load;
      const journal = await idle!.request<NonNullable<MCPackMetrics['journal']>>('metrics');
      const busyJournal = await busy!.request<NonNullable<MCPackMetrics['journal']>>('metrics');
      expect(journal.flushes).toBeGreaterThanOrEqual(100);
      expect(busyJournal.flushes).toBeGreaterThan(journal.flushes);
      const fsyncP99 = journal.fsyncProbe!.p99Ms;
      expect(journal.lockWaitP99Ms, `idle copy's lock wait p99 ${journal.lockWaitP99Ms} ms, fsync p99 ${fsyncP99} ms`).toBeLessThanOrEqual(fsyncP99);
    },
    120_000,
  );
});
