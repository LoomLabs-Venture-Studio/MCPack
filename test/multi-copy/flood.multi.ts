/**
 * Decisions under a flood, through two copies (plan 19-12 Task 2; ADR-003
 * §5.8 FL-3; ADR-004 decision 11; RT-15; carry C12).
 *
 * FL-2's flood is requests past a deployment-wide cap: here `tip` past its
 * rolling cap `tip.cap`, which every copy shares, so every flooded call is
 * refused and its `denied` record is written before the refusal (board Q2
 * (a)). While the flood runs, approver decisions are timed in one copy and
 * compared with the same decisions unloaded.
 *
 * **What is asserted** (board decision D-19-46, in both forms): every
 * approver decision completes, none takes over 2,000 ms, and the p99 under
 * the flood stays under 250 ms (a human-scale limit). ADR-003's 2× line
 * (loaded p99 within twice the unloaded p99) fails by construction within
 * one copy: a decision waits for the flood's flush in flight and then its
 * own (one flush in flight, D-19-10), so the loaded median is about 1.8× the
 * unloaded. So the ratio, the p50s and p99s, fsync_p99 and the margins are
 * printed and reported, not judged. A priority lane for approver decisions
 * is carried to Phase 20 or 22; the ratio is revisited then.
 *
 * - **Two copies:** the above, and every hold event the journal holds is
 *   delivered to the subscriber or counted in its `missed`.
 * - **One copy:** the above, with no second copy flushing.
 *
 * **Noise control** (CTO decision, after one 0.25 ms margin in a full run
 * with other suites alongside): this file runs
 * alone, after every other multi-copy suite (`vitest.multi.config.ts`), and
 * the unloaded and loaded decisions are timed in interleaved blocks, 4 × 50
 * each in ABBA order (unloaded, loaded, loaded, unloaded, …), so a drift on
 * the machine falls on both phases alike, as in the board's judged method.
 *
 * Each run prints its numbers for the summary and 19-16's two-copy cell.
 * Real processes (`dist/`): at least 30 s.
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
import { completeLines } from '../support/complete-lines.js';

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

/** Decisions timed per phase: enough that a nearest-rank p99 isn't the maximum (with 60 it was), as MC-5's 200. */
const DECISIONS = 200;
/** The phases' blocks, interleaved in ABBA order: 4 blocks of 50 decisions each, unloaded (`u`) and loaded (`l`). */
const BLOCKS = ['u', 'l', 'l', 'u', 'u', 'l', 'l', 'u'] as const;
const BLOCK = DECISIONS / 4;
/** After the flood starts, before a loaded block; after it stops, before the next block. */
const SETTLE_MS = 500;
/** No decision may take longer (no starvation). */
const STARVED_MS = 2_000;
/** The p99 of decisions under the flood stays under this (D-19-46: a human-scale limit). */
const FLOOD_P99_LIMIT_MS = 250;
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

interface FloodRun {
  readonly unloaded: number[];
  readonly loaded: number[];
  /** The deciding copy's startup fsync probe, this run. */
  readonly fsyncP99Ms: number;
  readonly floodCalls: number[];
  readonly holds: string[];
}

/** A deployment, `copies` copies started, the cap spent; decisions timed in the first copy, unloaded then under the flood. */
async function floodRun(copies: 1 | 2): Promise<{ readonly d: CopyDeployment; readonly procs: CopyProcess[]; readonly run: FloodRun }> {
  const d = copyDeployment(root(), {
    tipCap: 3,
    deploymentId: `fl3-${copies}`,
    fsyncProbe: 'startup',
    events: { subscribers: [{ name: 'fin', roles: ['finance'] }] },
    // One person makes every hold here, faster than the default creation rate (60 a minute, bursts of 20).
    admission: { openPlans: 32, pendingHolds: 32, perMinute: 6_000, burst: 1_000, deploymentWide: 10_000 },
  });
  const started: CopyProcess[] = [];
  for (let i = 0; i < copies; i += 1) started.push(await start(d));
  const a = started[0]!;
  const other = started[copies - 1]!;
  // The deployment-wide cap, spent: from here every tip, in any copy, is refused.
  for (let i = 0; i < 3; i += 1) expect((await started[i % copies]!.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).isError).toBe(false);
  expect((await other.request<CallAnswer>('call', { tool: 'tip', args: { amount: 1 } })).isError).toBe(true);
  const plan = await a.request<{ plan_handle: string }>('declare', { tool: 'refund', calls: 2 * DECISIONS + 10 });
  const holds: string[] = [];

  // Warm-up, then the phases' blocks interleaved (ABBA): the flood runs through every copy during a loaded block.
  await decisions(a, plan.plan_handle, 5, holds);
  const unloaded: number[] = [];
  const loaded: number[] = [];
  const calls = started.map(() => 0);
  const per = (2 * FLOOD) / copies;
  for (const phase of BLOCKS) {
    if (phase === 'u') {
      unloaded.push(...(await decisions(a, plan.plan_handle, BLOCK, holds)));
      continue;
    }
    await Promise.all(started.map((p) => p.request('floodStart', { tool: 'tip', args: { amount: 1 }, concurrency: per })));
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    loaded.push(...(await decisions(a, plan.plan_handle, BLOCK, holds)));
    const flooded = await Promise.all(started.map((p) => p.request<{ calls: number; refused: number }>('floodStop')));
    flooded.forEach((f, i) => {
      expect(f.calls).toBeGreaterThan(0);
      expect(f.refused).toBe(f.calls);
      calls[i]! += f.calls;
    });
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  }
  expect([unloaded.length, loaded.length]).toEqual([DECISIONS, DECISIONS]);
  const fsyncP99Ms = (await a.request<MCPackMetrics>('metricsAll')).journal!.fsyncProbe!.p99Ms;
  return { d, procs: started, run: { unloaded, loaded, fsyncP99Ms, floodCalls: calls, holds } };
}

/**
 * Prints the run's numbers (the test output carries them, passed or not): the p50s and p99s, the ratio and fsync
 * p99 (reported, not judged; D-19-46), and the margins against the asserted limits.
 */
function report(form: string, run: FloodRun): void {
  const ms = (x: number): string => x.toFixed(2);
  const max = Math.max(...run.unloaded, ...run.loaded);
  process.stdout.write(
    `FL-3 (${form}): ${DECISIONS} decisions per phase; unloaded p50 ${ms(median(run.unloaded))} ms, p99 ${ms(p99(run.unloaded))} ms; ` +
      `loaded p50 ${ms(median(run.loaded))} ms, p99 ${ms(p99(run.loaded))} ms; max ${ms(max)} ms; ` +
      `ratio ${(p99(run.loaded) / p99(run.unloaded)).toFixed(2)} (reported); fsync p99 ${ms(run.fsyncP99Ms)} ms (startup probe); ` +
      `p99 margin ${ms(FLOOD_P99_LIMIT_MS - p99(run.loaded))} ms against ${FLOOD_P99_LIMIT_MS} ms; ` +
      `max margin ${ms(STARVED_MS - max)} ms against ${STARVED_MS} ms; flood calls ${run.floodCalls.join('+')}\n`,
  );
}

/** D-19-46's assertions: every decision completed (each `decideTimed` answered ok), none over 2,000 ms, the loaded p99 under 250 ms. */
function assertHumanScale(run: FloodRun): void {
  expect([run.unloaded.length, run.loaded.length]).toEqual([DECISIONS, DECISIONS]);
  expect(Math.max(...run.unloaded, ...run.loaded)).toBeLessThanOrEqual(STARVED_MS);
  expect(p99(run.loaded)).toBeLessThan(FLOOD_P99_LIMIT_MS);
}

describe('decisions under a flood (FL-3)', () => {
  it(
    'FL-3 (two copies; D-19-46): with the flood past a deployment-wide cap running through two copies, every approver decision completes, none takes over 2,000 ms, the p99 under the flood stays under 250 ms (the ratio is reported), and every hold event is delivered or counted as missed',
    async () => {
      const { d, procs: [a], run } = await floodRun(2);
      report('two copies', run);
      assertHumanScale(run);

      // Every hold event in the journal is delivered to the subscriber, or counted in its missed.
      await a!.request('runsIdle');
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
          completeLines(readFileSync(file, 'utf8'))
            .flatMap((l) => (JSON.parse(l) as { events: { eventId: string }[] }).events.map((e) => e.eventId)),
        );
      };
      await vi.waitFor(async () => {
        const expected = await journalEvents();
        const got = delivered();
        const metrics = await a!.request<MCPackMetrics>('metricsAll');
        const missed = metrics.holdEvents!.subscribers.find((s) => s.name === 'fin')!.missed;
        const lost = [...expected].filter((id) => !got.has(id)).length;
        expect(expected.size).toBeGreaterThanOrEqual(3 * run.holds.length);
        expect(lost).toBeLessThanOrEqual(missed);
      }, { timeout: 30_000, interval: 250 });
    },
    120_000,
  );

  it(
    'FL-3 (one copy; D-19-46): with the same flood through a single copy, every approver decision completes, none takes over 2,000 ms, and the p99 under the flood stays under 250 ms (the ratio is reported)',
    async () => {
      const { run } = await floodRun(1);
      report('one copy', run);
      assertHumanScale(run);
    },
    120_000,
  );
});
