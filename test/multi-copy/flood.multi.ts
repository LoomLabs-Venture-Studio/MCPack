/**
 * Decisions under a flood, through two copies (plan 19-12 Task 2; ADR-003
 * §5.8 FL-3; ADR-004 decision 11; RT-15; carry C12).
 *
 * FL-2's flood is requests past a deployment-wide cap: here `tip` past its
 * rolling cap `tip.cap`, which every copy shares, so every flooded call is
 * refused and its `denied` record is written before the refusal (board Q2
 * (a)). While both copies flood, approver decisions are timed in one copy and
 * compared with the same decisions unloaded: their p99 stays within twice the
 * unloaded p99. Every hold event the journal holds is delivered to the
 * subscriber or counted in its `missed`.
 *
 * The numbers are printed for 19-16 (the two-copy cell). Real processes
 * (`dist/`): at least 30 s.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFileOps } from '../../src/journal/fileops.js';
import { inspectJournal } from '../../src/journal/recover.js';
import type { MCPackMetrics } from '../../src/metrics.js';
import { copyDeployment } from '../support/copy-runner.js';
import type { CallAnswer, CopyDeployment, CopyProcess } from '../support/copy-runner.js';

const roots: string[] = [];
const procs: CopyProcess[] = [];

afterEach(async () => {
  for (const proc of procs.splice(0)) await proc.kill().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-mc-fl-'));
  roots.push(dir);
  return dir;
}

/** Decisions timed per phase. */
const DECISIONS = 60;
/** Flooding calls in flight per copy. */
const FLOOD = 4;

/** Nearest-rank p99 (the harnesses' rule). */
function p99(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(0.99 * sorted.length) - 1)]!;
}

const median = (samples: readonly number[]): number => [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)]!;

async function start(d: CopyDeployment): Promise<CopyProcess> {
  const proc = await d.start();
  procs.push(proc);
  return proc;
}

/** Holds made and decided one after another through `proc`; each decision's time in ms. */
async function decisions(proc: CopyProcess, planHandle: string, n: number, holds: string[]): Promise<number[]> {
  const times: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const answer = await proc.request<CallAnswer>('call', { tool: 'refund', args: { amount: 150, plan_handle: planHandle } });
    const holdId = (JSON.parse(answer.text) as { hold_id: string }).hold_id;
    holds.push(holdId);
    const decided = await proc.request<{ ms: number; result: { ok: boolean } }>('decideTimed', { holdId, as: 'fin1' });
    expect(decided.result.ok).toBe(true);
    times.push(decided.ms);
  }
  return times;
}

describe('decisions under a flood (FL-3)', () => {
  it(
    'FL-3: with the flood past a deployment-wide cap running through two copies, approver decisions keep their p99 within twice the unloaded p99, and every hold event is delivered or counted as missed',
    async () => {
      const d = copyDeployment(root(), {
        tipCap: 3,
        deploymentId: 'fl3',
        events: { subscribers: [{ name: 'fin', roles: ['finance'] }] },
        // One person makes every hold here, faster than the default creation rate (60 a minute, bursts of 20).
        admission: { openPlans: 32, pendingHolds: 32, perMinute: 6_000, burst: 1_000, deploymentWide: 10_000 },
      });
      const a = await start(d);
      const b = await start(d);
      // The deployment-wide cap, spent: from here every tip, in either copy, is refused.
      for (let i = 0; i < 3; i += 1) expect((await (i % 2 === 0 ? a : b).request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).isError).toBe(false);
      expect((await b.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).isError).toBe(true);
      const plan = await a.request<{ plan_handle: string }>('declare', { tool: 'refund', calls: 2 * DECISIONS + 10 });
      const holds: string[] = [];

      // Warm-up, then unloaded.
      await decisions(a, plan.plan_handle, 5, holds);
      const unloaded = await decisions(a, plan.plan_handle, DECISIONS, holds);

      // The flood through both copies, then the same decisions.
      await Promise.all([a, b].map((p) => p.request('floodStart', { tool: 'tip', args: { amount: 1 }, concurrency: FLOOD })));
      await new Promise((resolve) => setTimeout(resolve, 500));
      const loaded = await decisions(a, plan.plan_handle, DECISIONS, holds);
      const flooded = await Promise.all([a, b].map((p) => p.request<{ calls: number; refused: number }>('floodStop')));
      for (const f of flooded) {
        expect(f.calls).toBeGreaterThan(0);
        expect(f.refused).toBe(f.calls);
      }

      const report = {
        decisions: DECISIONS,
        unloaded: { p50: median(unloaded), p99: p99(unloaded) },
        loaded: { p50: median(loaded), p99: p99(loaded) },
        floodCalls: flooded.map((f) => f.calls),
      };
      console.log(`FL-3 ${JSON.stringify(report)}`);
      expect(p99(loaded)).toBeLessThanOrEqual(2 * p99(unloaded));

      // Every hold event in the journal is delivered to the subscriber, or counted in its missed.
      await a.request('runsIdle');
      const journalEvents = async (): Promise<Set<string>> => {
        const ids = new Set<string>();
        await inspectJournal(d.journalPath, createFileOps(), {
          onBatch: (batch) => {
            for (const r of batch.records) if (r.kind === 'event') ids.add((r.event as unknown as { eventId: string }).eventId);
          },
        });
        return ids;
      };
      const delivered = (): Set<string> => {
        const file = join(d.root, 'events-fin.jsonl');
        if (!existsSync(file)) return new Set();
        return new Set(
          readFileSync(file, 'utf8')
            .split('\n')
            .filter((l) => l !== '')
            .flatMap((l) => (JSON.parse(l) as { events: { eventId: string }[] }).events.map((e) => e.eventId)),
        );
      };
      await vi.waitFor(async () => {
        const expected = await journalEvents();
        const got = delivered();
        const metrics = await a.request<MCPackMetrics>('metricsAll');
        const missed = metrics.holdEvents!.subscribers.find((s) => s.name === 'fin')!.missed;
        const lost = [...expected].filter((id) => !got.has(id)).length;
        expect(expected.size).toBeGreaterThanOrEqual(3 * holds.length);
        expect(lost).toBeLessThanOrEqual(missed);
      }, { timeout: 30_000, interval: 250 });
    },
    120_000,
  );
});
