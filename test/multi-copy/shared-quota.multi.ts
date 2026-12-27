/**
 * Shared quotas and caps across real copies (plan 19-08 Task 2; ADR-001 §7
 * T-M1; WB's bound from T-M9 as MC-5).
 *
 * T-M1: 2 and 6 copies send concurrent gated calls against one plan with a
 * quota of 10, and against one rolling cap: exactly 10 effects and exactly
 * the cap; every CAS is checked under the write lock after catch-up, so no
 * copy spends what another already spent. MC-5, re-specified by the CTO to
 * the board's decisions (D-19-43, D-19-45): an idle copy beside a saturated
 * one is never starved, by WB's pre-registered rules (p99 overtakes at most
 * 1, no wait over 2,000 ms), and completes every call; its waits, the
 * holder's hold and fsync_p99 are reported, not judged (19-16's baseline).
 * It runs with compaction off (CTO, MC-5's diagnosis): compaction holds the
 * write lock as one exclusive section, which is not what WB's rules are
 * about. MC-5c reports a call's latency beside a compaction, not judged
 * (19-15's carry: build the snapshot before the lock, reload before it).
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

/**
 * How far a copy's clock (stamps and stalls: its start time plus a monotonic clock) is ahead of this process's:
 * on WSL2 the wall clock drifts from the monotonic one, so processes started at different times disagree, by
 * seconds at times. Copies started together agree with each other.
 */
async function skewOf(proc: CopyProcess): Promise<number> {
  const before = performance.timeOrigin + performance.now();
  const theirs = await proc.request<number>('now');
  return theirs - (before + performance.timeOrigin + performance.now()) / 2;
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
    "MC-5: an idle copy beside a saturated one is never starved (WB's rules: p99 overtakes <= 1, no wait over 2,000 ms) and completes every call; its waits are reported, not judged",
    async () => {
      // Compaction off: its exclusive hold is MC-5c's subject.
      const d = copyDeployment(root(), { fsyncProbe: 'startup', compactionTimers: false });
      const [busy, idle] = await d.startMany(2);
      procs.push(busy!, idle!);
      const now = (): number => performance.timeOrigin + performance.now();
      let saturating = true;
      const load = (async () => {
        while (saturating) await busy!.request('burst', { tool: 'note', args: {}, n: 32 });
      })();
      await new Promise((resolve) => setTimeout(resolve, 500));
      // One call every 100 ms on the idle copy, for about 10 s; every one completes.
      const from = now();
      const calls: number[] = [];
      const spans: [number, number][] = [];
      for (let i = 0; i < 100; i += 1) {
        const start = now();
        const answer = await idle!.request<CallAnswer>('call', { tool: 'note', args: {} });
        const end = now();
        calls.push(end - start);
        spans.push([start, end]);
        expect(answer.isError).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const to = now();
      saturating = false;
      await load;
      const [busyStamps, idleStamps, busyStalls, idleStalls] = await Promise.all([
        busy!.request<[number, number, number][]>('stamps'),
        idle!.request<[number, number, number][]>('stamps'),
        busy!.request<[number, number, number][]>('stalls'),
        idle!.request<[number, number, number][]>('stalls'),
      ]);
      const journal = await idle!.request<NonNullable<MCPackMetrics['journal']>>('metrics');
      // This process's times on the copies' clock.
      const skew = await skewOf(idle!);
      const [fromAt, toAt] = [from + skew, to + skew];
      // T-M9 §6 and §8: overtakes are the busy copy's acquisitions while an idle flush waited; floor-index percentiles.
      const counted = idleStamps.filter(([ready]) => ready >= fromAt && ready <= toAt);
      const acquisitions = busyStamps.map(([, acquired]) => acquired).sort((x, y) => x - y);
      const atOrBelow = (t: number): number => {
        let lo = 0;
        let hi = acquisitions.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (acquisitions[mid]! <= t) lo = mid + 1;
          else hi = mid;
        }
        return lo;
      };
      const overtakes = counted.map(([ready, acquired]) => atOrBelow(acquired) - atOrBelow(ready));
      const waits = counted.map(([ready, acquired]) => acquired - ready);
      const holds = busyStamps.filter(([ready]) => ready >= fromAt && ready <= toAt).map(([, acquired, released]) => released - acquired);
      const pct = (xs: readonly number[], q: number): number => {
        const sorted = [...xs].sort((x, y) => x - y);
        return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
      };
      const ms = (x: number): string => x.toFixed(2);
      process.stdout.write(
        `MC-5 (reported, not judged; D-19-45): idle flushes ${counted.length}; idle wait p50 ${ms(pct(waits, 0.5))} ms, ` +
          `p99 ${ms(pct(waits, 0.99))} ms, max ${ms(Math.max(...waits))} ms; overtakes p99 ${pct(overtakes, 0.99)}, max ${Math.max(...overtakes)}; ` +
          `longest idle call ${ms(Math.max(...calls))} ms; holder's hold p50 ${ms(pct(holds, 0.5))} ms, p99 ${ms(pct(holds, 0.99))} ms ` +
          `(${holds.length} flushes); fsync p99 ${ms(journal.fsyncProbe!.p99Ms)} ms (startup probe, ${journal.fsyncProbe!.samples} samples)\n`,
      );
      // Taken apart (reported, not judged): the longest call and the longest wait, against the busy copy's holds and
      // both copies' event-loop stalls (cpu: what the process used meanwhile), so a slow one shows what held it up.
      const r = (x: number): number => Math.round(x);
      const longestOf = (xs: readonly (readonly number[])[]): readonly number[] => xs.reduce((x, y) => (y[1]! - y[0]! > x[1]! - x[0]! ? y : x));
      const busyIn = (a: number, b: number): number[] => busyStamps.filter(([, acq, rel]) => acq < b && rel > a).map(([, acq, rel]) => rel - acq);
      const stallsIn = (st: readonly [number, number, number][], a: number, b: number): string[] =>
        st.filter(([s0, s1]) => s0 < b && s1 > a).map(([s0, s1, cpu]) => `${r(s1 - s0)} ms at +${r(s0 - a)} (cpu ${r(cpu)} ms)`);
      const around = (a: number, b: number): string => {
        const held = busyIn(a, b);
        return `busy holds ${held.length} (longest ${ms(Math.max(0, ...held))} ms), idle stalls [${stallsIn(idleStalls, a, b).join(', ')}], busy stalls [${stallsIn(busyStalls, a, b).join(', ')}]`;
      };
      const [callFrom, callTo] = (longestOf(spans) as [number, number]).map((t) => t + skew) as [number, number];
      const inCall = idleStamps
        .filter(([ready, , released]) => ready < callTo && released > callFrom)
        .map(([ready, acquired, released]) => `+${r(ready - callFrom)}: wait ${ms(acquired - ready)}, overtakes ${atOrBelow(acquired) - atOrBelow(ready)}, hold ${ms(released - acquired)}`);
      const [waitFrom, waitTo] = longestOf(counted) as [number, number];
      const busyJournal = await busy!.request<NonNullable<MCPackMetrics['journal']>>('metrics');
      process.stdout.write(
        `MC-5 detail: longest call ${ms(callTo - callFrom)} ms: idle flushes [${inCall.join('; ')}]; ${around(callFrom, callTo)}. ` +
          `Longest wait ${ms(waitTo - waitFrom)} ms: overtakes ${atOrBelow(waitTo) - atOrBelow(waitFrom)}; ${around(waitFrom, waitTo)}. ` +
          `Busy's longest hold ${ms(Math.max(...holds))} ms. Compactions: busy ${busyJournal.compactions}, idle ${journal.compactions}.\n`,
      );
      expect(busyJournal.compactions + journal.compactions).toBe(0);
      expect(counted.length).toBeGreaterThanOrEqual(100);
      expect(holds.length).toBeGreaterThan(counted.length);
      // WB's pre-registered rules (19-TM9 §9): no starvation.
      expect(pct(overtakes, 0.99)).toBeLessThanOrEqual(1);
      expect(Math.max(...waits)).toBeLessThanOrEqual(2_000);
      expect(Math.max(...calls)).toBeLessThanOrEqual(2_000);
    },
    120_000,
  );

  it(
    "MC-5c: a call beside a copy that compacts waits out the compaction's exclusive hold and the first flush after it; reported, not judged (19-15's carry)",
    async () => {
      // A durable wait far past the default 2 s: on a busy machine the compaction's hold and the flush after it can
      // take that long, and the call would be refused. It still has to wait them out and succeed.
      const d = copyDeployment(root(), { compactionTimers: false, durableWaitTimeoutMs: 30_000 });
      const [compactor, caller] = await d.startMany(2);
      procs.push(compactor!, caller!);
      const now = (): number => performance.timeOrigin + performance.now();
      const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
      // Something to compact: the compacting copy saturated, as MC-5's busy copy is, and kept so through the compaction.
      let saturating = true;
      const load = (async () => {
        while (saturating) await compactor!.request('burst', { tool: 'note', args: {}, n: 32 });
      })();
      await sleep(3_000);
      // The other copy calls every 20 ms from before the compaction to after it.
      let calling = true;
      const spans: [number, number][] = [];
      const calls = (async () => {
        while (calling) {
          const start = now();
          const answer = await caller!.request<CallAnswer>('call', { tool: 'note', args: {} });
          spans.push([start, now()]);
          expect(answer.isError).toBe(false);
          await sleep(20);
        }
      })();
      await sleep(300);
      const compacted = await compactor!.request<{ done: boolean }>('compact');
      await sleep(1_000);
      calling = false;
      saturating = false;
      await Promise.all([calls, load]);
      expect(compacted.done).toBe(true);
      const [compactorStamps, callerStamps, compactorJournal] = await Promise.all([
        compactor!.request<[number, number, number, number][]>('stamps'),
        caller!.request<[number, number, number, number][]>('stamps'),
        compactor!.request<{ exclusive: { holds: number; maxHoldMs: number; maxLockWaitMs: number } }>('journalMetrics'),
      ]);
      // The compaction's hold is one exclusive section, stamped apart from flushes and counted in the store's metrics.
      const sections = compactorStamps.filter(([, , , exclusive]) => exclusive === 1);
      expect(sections).toHaveLength(1);
      const [, holdFrom, holdTo] = sections[0]!;
      expect(compactorJournal.exclusive.holds).toBe(1);
      expect(compactorJournal.exclusive.maxHoldMs).toBeCloseTo(holdTo - holdFrom, 1);
      const ms = (x: number): string => x.toFixed(2);
      const skew = await skewOf(caller!);
      const overlapping = spans.filter(([a, b]) => a + skew < holdTo && b + skew > holdFrom).map(([a, b]) => b - a);
      // The other copy's flushes that waited while the compactor held the lock, and what they then held.
      const waitedOut = callerStamps.filter(([ready, acquired, , exclusive]) => exclusive === 0 && ready < holdTo && acquired > holdFrom);
      const firstAfter = (stamps: readonly [number, number, number, number][]): string => {
        const next = stamps.find(([, acquired, , exclusive]) => exclusive === 0 && acquired >= holdTo);
        return next === undefined ? 'none' : `wait ${ms(next[1] - next[0])} ms, hold ${ms(next[2] - next[1])} ms`;
      };
      process.stdout.write(
        `MC-5c (reported, not judged; 19-15's carry): compaction's hold ${ms(holdTo - holdFrom)} ms after a lock wait of ${ms(compactorJournal.exclusive.maxLockWaitMs)} ms; ` +
          `the other copy's calls overlapping it ${overlapping.length} (longest ${ms(Math.max(0, ...overlapping))} ms), longest call ${ms(Math.max(...spans.map(([a, b]) => b - a)))} ms; ` +
          `its flushes that waited on it ${waitedOut.length} (longest wait ${ms(Math.max(0, ...waitedOut.map(([r, a]) => a - r)))} ms); ` +
          `first flush after it: the other copy's ${firstAfter(callerStamps)}, the compactor's ${firstAfter(compactorStamps)}\n`,
      );
    },
    120_000,
  );
});
