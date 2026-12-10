/**
 * 19-16: durable latency (board Q4 (a), D-19-08; D-19-45). The durable
 * limits and verdict (LD-1), what can't give a judged verdict (LD-2), the
 * two-copy cell (LD-3, T-M9's CI confirmation) and the self-test that a slow
 * durable commit fails the harness (LD-4). No latency number is asserted:
 * the judged run is `latency-v2.ts --durable`, on the board's machine
 * (19-18) and with the CI ceilings in the `latency` job.
 *
 * Two harness runs are spawned once, at the same time, through `npx tsx` (as
 * LC-3): a quick durable run with the copies (LD-3, T-M9) and the LD-4
 * self-test (six repetitions, no copies, G0′d's fsync stubbed past the board
 * limits; CTO decision 3). Gp′d's side of LD-4 is checked in process: the
 * same stub reaches every Gp′d call, and a Gp′d miss alone exits 1.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statfsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import { startIssuerServer } from './support/identity-kit.js';
import type { IssuerServer } from './support/identity-kit.js';
import {
  BOARD_LIMITS,
  CI_LIMITS,
  DURABLE_BASE,
  DURABLE_CONC,
  JUDGED_FSYNC_SAMPLES,
  durableExitCode,
  durableJudgeability,
  durableLimit,
  durableVerdict,
  judgeDurable,
  makeGatedDurable,
  stubDelayBeyondLimit,
} from './harness/latency-gated.js';
import type { LimitsProfile } from './harness/latency-gated.js';
import {
  BUSY_IDLE_REPS,
  analyseCopies,
  busyIdleCell,
  checkDurableDirectory,
  commonCopyFlushes,
  durableSessionPlan,
  twoCopyCell,
  unexplainedRefusals,
} from './harness/latency-copies.js';
import type { CopiesAnalysis, CopyResult } from './harness/latency-copies.js';
import { REFERENCE_SAMPLES, sessionFsyncP99 } from './harness/fsync-reference.js';
import { ENDPOINT } from './harness/latency-variants.js';
import type { DurableVariant } from './harness/latency-variants.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const REPS = 15;
/** Run p99s by repetition: B1′ at 1 ms, each durable variant at 1 ms plus its added ms at that N. */
const runsWith =
  (added: Readonly<Record<DurableVariant, Readonly<Record<number, number>>>>) =>
  (variant: 'B1' | DurableVariant, conc: number): number[] =>
    Array.from({ length: REPS }, (_, i) => 1 + (variant === 'B1' ? 0 : added[variant][conc]!) + i * 0.001);
const FULL = durableJudgeability({ quick: false, references: [{ n: 1000 }, { n: 1000 }] });

interface Spawned {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** The harness through `npx tsx`, as LC-3 runs it (tsx is not a dependency). */
function harness(args: readonly string[]): Promise<Spawned> {
  return new Promise((done) => {
    const child = spawn('npx', ['--yes', 'tsx', 'test/harness/latency-v2.ts', ...args], { cwd: ROOT });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('close', (status) => done({ status, stdout, stderr }));
  });
}

/** The report: the JSON object that starts durable mode's stdout. */
function reportOf(stdout: string): Record<string, unknown> {
  const end = stdout.indexOf('\n}\n');
  if (end < 0) throw new Error(`no report in stdout: ${stdout.slice(0, 400)}`);
  return JSON.parse(stdout.slice(0, end + 2)) as Record<string, unknown>;
}

let quickRun: Spawned;
let stubRun: Spawned;

beforeAll(async () => {
  [quickRun, stubRun] = await Promise.all([
    harness(['--durable', '--quick']),
    // LD-4: the board limits explicitly; every journal fsync of G0′d waits that run's limit plus 3 ms (Gp′d runs unstubbed).
    harness(['--durable', '--quick', '--reps', '6', '--no-copies', '--stub-beyond-limit-ms', '3', '--limits', 'board']),
  ]);
}, 1_800_000);

describe('LD-1: durable limits (Q4 (a)) and the verdict', () => {
  it('LD-1: each limit is the Phase 18 limit of its variant, N and profile plus 2 × the session’s fsync_p99', () => {
    // The Phase 18 profiles are unchanged (D-18-47, D-18-48).
    expect(BOARD_LIMITS).toStrictEqual({ G0: { 1: 1, 32: 2 }, Gp: { 1: 1.5, 32: 20 } });
    expect(CI_LIMITS).toStrictEqual({ G0: { 1: 50, 32: 50 }, Gp: { 1: 150, 32: 150 } });
    expect(DURABLE_BASE).toStrictEqual({ G0d: 'G0', Gpd: 'Gp' });
    expect(DURABLE_CONC).toEqual([1, 32]);
    const expected: Record<LimitsProfile, Record<DurableVariant, Record<number, number>>> = {
      board: { G0d: { 1: 1, 32: 2 }, Gpd: { 1: 1.5, 32: 20 } },
      ci: { G0d: { 1: 50, 32: 50 }, Gpd: { 1: 150, 32: 150 } },
    };
    for (const F of [0.188, 7.793, 30]) {
      for (const profile of ['board', 'ci'] as const) {
        for (const variant of ['G0d', 'Gpd'] as const) {
          for (const conc of [1, 32]) expect(durableLimit(profile, variant, conc, F)).toBeCloseTo(expected[profile][variant][conc]! + 2 * F, 9);
        }
      }
    }
    // Q4's worked example: F = 2 ms gives 6 ms without a plan and 24 ms with one, at N=32.
    expect(durableLimit('board', 'G0d', 32, 2)).toBe(6);
    expect(durableLimit('board', 'Gpd', 32, 2)).toBe(24);
    expect(() => durableLimit('board', 'G0d', 8, 1)).toThrow(/no limit for G0 at N=8/);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => durableLimit('ci', 'Gpd', 1, bad)).toThrow(/fsync_p99/);
  });

  it('LD-1: the verdict uses the CI upper bound, not the Hodges–Lehmann estimate, against base + 2F', () => {
    const base = Array.from({ length: REPS }, () => 1);
    // F = 1 ms: G0′d's board limit at N=1 is 3 ms. Most differences small, two large: HL within, the bound past it.
    const treat = [...Array.from({ length: 13 }, (_, i) => 2 + i * 0.01), 30, 30].map((d) => 1 + d);
    const v = durableVerdict('board', 'G0d', 1, 1, base, treat, FULL);
    expect(v.limitMs).toBe(3);
    expect(v.baseLimitMs).toBe(1);
    expect(v.summary.hodgesLehmann).toBeLessThanOrEqual(3);
    expect(v.summary.ci.upper!).toBeGreaterThan(3);
    expect(v.status).toBe('FAIL');
    expect(durableExitCode([v], FULL, false)).toBe(1);
    const ok = durableVerdict('board', 'G0d', 1, 1, base, base.map((b, i) => b + 2 + i * 0.01), FULL);
    expect(ok.status).toBe('PASS');
    expect(ok.summary.ci.upper!).toBeLessThanOrEqual(3);
    expect(durableExitCode([ok], FULL, false)).toBe(0);
  });

  it('LD-1: G0′d and Gp′d both block, each against its own durable limit', () => {
    // F = 0.5 ms. Gp′d 21 ms over B1′ at N=32 is past its board limit (20 + 1 ms) and within the CI's (150 + 1 ms).
    const gpdFails = runsWith({ G0d: { 1: 0.5, 32: 1 }, Gpd: { 1: 1, 32: 21.5 } });
    const board = judgeDurable('board', 0.5, gpdFails, FULL, false);
    expect(board.verdicts.Gpd.map((v) => [v.conc, v.limitMs, v.status])).toEqual([
      [1, 2.5, 'PASS'],
      [32, 21, 'FAIL'],
    ]);
    expect(board.verdicts.G0d.map((v) => [v.conc, v.limitMs, v.status])).toEqual([
      [1, 2, 'PASS'],
      [32, 3, 'PASS'],
    ]);
    expect(board.exitCode).toBe(1);
    expect(judgeDurable('ci', 0.5, gpdFails, FULL, false).exitCode).toBe(0);
    // G0′d alone past its limit fails too.
    expect(judgeDurable('board', 0.5, runsWith({ G0d: { 1: 2.5, 32: 1 }, Gpd: { 1: 1, 32: 5 } }), FULL, false).exitCode).toBe(1);
  });

  it('LD-1: the session’s F is the median of its references’ p99s (before and after)', () => {
    expect(sessionFsyncP99([{ p99Ms: 0.2 }, { p99Ms: 0.3 }])).toBe(0.25);
    expect(sessionFsyncP99([{ p99Ms: 9 }, { p99Ms: 1 }, { p99Ms: 4 }])).toBe(4);
    expect(() => sessionFsyncP99([])).toThrow(/at least one reference/);
    expect(() => sessionFsyncP99([{ p99Ms: 0 }])).toThrow(/finite number above 0/);
  });
});

describe('LD-2: what cannot give a judged verdict', () => {
  it('LD-2: fewer than 1,000 fsync samples, a quick run, or a missing reference is not judged', () => {
    expect(JUDGED_FSYNC_SAMPLES).toBe(1000);
    expect(REFERENCE_SAMPLES).toBe(1000);
    expect(FULL).toEqual({ judged: true, reasons: [] });
    const few = durableJudgeability({ quick: false, references: [{ n: 1000 }, { n: 999 }] });
    expect(few.judged).toBe(false);
    expect(few.reasons.join('; ')).toMatch(/999 .*at least 1000/);
    const quick = durableJudgeability({ quick: true, references: [{ n: 1000 }, { n: 1000 }] });
    expect(quick.judged).toBe(false);
    expect(quick.reasons.join('; ')).toMatch(/quick run/);
    expect(durableJudgeability({ quick: false, references: [{ n: 5000 }] }).judged).toBe(false);

    // Within the limit, but not judgeable: "not judged", never PASS; a full run then exits 1, a quick one 0.
    const base = Array.from({ length: REPS }, () => 1);
    const v = durableVerdict('ci', 'G0d', 1, 0.2, base, base.map((b) => b + 0.5), few);
    expect(v.status).toBe('not judged');
    expect(v.note).toMatch(/999/);
    expect(durableExitCode([v], few, false)).toBe(1);
    expect(durableExitCode([durableVerdict('ci', 'G0d', 1, 0.2, base, base.map((b) => b + 0.5), quick)], quick, true)).toBe(0);
    // One repetition: an unbounded CI is not judged in a quick run, and a FAIL in a full one.
    const one = durableVerdict('board', 'Gpd', 32, 1, [1], [2], quick);
    expect(one.status).toBe('not judged');
    expect(durableVerdict('board', 'Gpd', 32, 1, [1], [2], FULL).status).toBe('FAIL');
  });

  it('LD-2: a session directory on tmpfs, 9p, overlayfs or a network filesystem is refused', async () => {
    const on = (type: number) => ({ platform: 'linux' as const, statfs: () => ({ type }) });
    await expect(checkDurableDirectory('/x', on(0x01021994))).rejects.toThrow(/refused \(LD-2\).*tmpfs/);
    await expect(checkDurableDirectory('/x', on(0x01021997))).rejects.toThrow(/refused \(LD-2\).*9p/);
    await expect(checkDurableDirectory('/x', on(0x794c7630))).rejects.toThrow(/refused \(LD-2\).*overlayfs/);
    await expect(checkDurableDirectory('/x', on(0x6969))).rejects.toThrow(/refused \(LD-2\).*nfs/);
    await expect(checkDurableDirectory('/x', on(0xff534d42))).rejects.toThrow(/refused \(LD-2\).*cifs/);
    await expect(checkDurableDirectory('/x', on(0xef53))).resolves.toEqual({ type: '0xef53', name: 'ext4' });
  });

  const shmIsTmpfs = process.platform === 'linux' && existsSync('/dev/shm') && statfsSync('/dev/shm').type >>> 0 === 0x01021994;
  it.skipIf(!shmIsTmpfs)('LD-2: the harness refuses a tmpfs --dir before any run', () => {
    const run = spawnSync('npx', ['--yes', 'tsx', 'test/harness/latency-v2.ts', '--durable', '--quick', '--dir', '/dev/shm'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/refused \(LD-2\).*tmpfs/);
    expect(run.stdout).not.toMatch(/durable G0′d/);
  });
});

/** A copy's result with flush stamps at ns offsets from `base` (and nothing else). */
function copyResult(index: number, base: bigint, flushes: readonly [number, number, number][], extra: Partial<CopyResult> = {}): CopyResult {
  return {
    index,
    writer: index + 1,
    complete: true,
    calls: { warm: 0, total: 0 },
    refused: 0,
    closed: { samples: [], summary: null },
    open: { samples: null, summary: null },
    flushes: { base: String(base), ready: flushes.map((f) => f[0]), acquired: flushes.map((f) => f[1]), released: flushes.map((f) => f[2]) },
    drift: { wallMs: 0, monoMs: 0, ppm: 0 },
    journal: null,
    ...extra,
  };
}

const MS = 1e6;

describe('LD-3: the two-copy cell (reported, D-19-45)', () => {
  it('LD-3: the session runs the two-copy cell with every judged pair, and the one-busy-one-idle cell in repetitions 0, 3, 6, 9, 12', () => {
    const plan = durableSessionPlan({ reps: 15, conc: [1, 32], copies: true });
    expect(plan.filter((s) => s.kind === 'single')).toHaveLength(15 * 2 * 3);
    expect(plan.filter((s) => s.kind === 'two-copy')).toHaveLength(15 * 2);
    expect(BUSY_IDLE_REPS).toEqual([0, 3, 6, 9, 12]);
    expect(plan.filter((s) => s.kind === 'one-busy-one-idle').map((s) => s.rep)).toEqual([0, 0, 3, 3, 6, 6, 9, 9, 12, 12]);
    const order = (rep: number, conc: number) =>
      plan.filter((s) => s.rep === rep && (s.kind === 'single' || s.kind === 'two-copy') && s.conc === conc).map((s) => (s.kind === 'single' ? s.variant : s.kind));
    expect(order(0, 1)).toEqual(['B1', 'G0d', 'Gpd', 'two-copy']);
    expect(order(1, 32)).toEqual(['two-copy', 'Gpd', 'G0d', 'B1']);
    const forms = (rep: number) => plan.filter((s) => s.kind === 'one-busy-one-idle' && s.rep === rep).map((s) => (s.kind === 'one-busy-one-idle' ? s.form : ''));
    expect(forms(0)).toEqual(['one-copy', 'two-copies']);
    expect(forms(3)).toEqual(['two-copies', 'one-copy']);
    expect(plan.every((s) => s.kind !== 'single' || (s.variant === 'Gpd') === (s.workload === 'Wg'))).toBe(true);
    expect(durableSessionPlan({ reps: 2, conc: [1, 32], copies: false }).every((s) => s.kind === 'single')).toBe(true);
  });

  it('LD-3: two processes’ flushes on one clock give lock wait, hold, handoff and overtakes', async () => {
    // Copy 1 waits while copy 0 holds the lock: its base is 0.2 ms after copy 0's.
    const a = copyResult(0, 1_000_000_000n, [[0, 0.1 * MS, 0.5 * MS]], { closed: { samples: [1, 2], summary: null } });
    const b = copyResult(1, 1_000_200_000n, [[0, 0.4 * MS, 0.7 * MS]], { closed: { samples: [3, 4], summary: null } });
    const flushes = commonCopyFlushes([a, b]);
    expect(flushes.map((f) => [f.proc, f.ready, f.acquired, f.released])).toEqual([
      [0, 0, 0.1 * MS, 0.5 * MS],
      [1, 0.2 * MS, 0.6 * MS, 0.9 * MS],
    ]);
    const analysis = await analyseCopies([a, b]);
    expect(analysis.writers).toEqual([1, 2]);
    expect(analysis.e2e?.n).toBe(4);
    expect(analysis.lockWait?.max).toBeCloseTo(0.4, 9);
    expect(analysis.hold?.max).toBeCloseTo(0.4, 9);
    // v2's handoff (19-01): copy 1 acquired 0.1 ms after copy 0 released.
    expect(analysis.handoff).toMatchObject({ n: 1 });
    expect(analysis.handoff!.p99).toBeCloseTo(0.1, 9);
    expect(analysis.overtakes).toEqual({ p99: 0, max: 0 });
    // With copy 1 as the idle copy, its flushes give the wait and copy 0's the hold.
    const idle = await analyseCopies([a, b], 1);
    expect(idle.lockWait?.n).toBe(1);
    expect(idle.hold?.max).toBeCloseTo(0.4, 9);
  });

  const analysis = (p99: number, lockWaitP99: number, handoffP99: number): CopiesAnalysis => ({
    copies: 2,
    writers: [1, 2],
    complete: true,
    flushes: 10,
    e2e: { n: 100, p50: p99 / 2, p99, max: p99 },
    open: null,
    busy: null,
    lockWait: { n: 10, p50: lockWaitP99 / 2, p99: lockWaitP99, max: lockWaitP99 },
    hold: { n: 10, p50: 1, p99: 2, max: 2 },
    handoff: { n: 10, p50: handoffP99 / 2, p99: handoffP99, max: handoffP99 },
    overtakes: { p99: 0, max: 1 },
    longestOpenMs: null,
    crossCopyConflicts: 0,
    refused: 0,
    durableTimeouts: 0,
    driftPpm: [0, 0],
  });

  it('LD-3 / T-M9: the cell reports the added p99 over one copy and over B1′, and lock wait and handoff against ½ fsync_p99', () => {
    const runs = Array.from({ length: REPS }, (_, rep) => ({ rep, conc: 32, analysis: analysis(10 + rep * 0.01, 3, 0.2) }));
    const cell = twoCopyCell({
      conc: 32,
      runs,
      oneCopy: Array.from({ length: REPS }, (_, i) => 8 + i * 0.01),
      b1: Array.from({ length: REPS }, (_, i) => 5 + i * 0.01),
      fsyncP99Ms: 1,
      oneCopyLineMs: durableLimit('board', 'G0d', 32, 1),
      reps: REPS,
    });
    expect(cell.vsOneCopy.hodgesLehmann).toBeCloseTo(2, 6);
    expect(cell.vsB1.hodgesLehmann).toBeCloseTo(5, 6);
    expect(cell.oneCopyLineMs).toBe(4);
    expect(cell.withinOneCopyLine).toBe(false);
    // T-M9's line, ½ F: lock wait 3 ms is over 0.5 ms; handoff 0.2 ms is within.
    expect(cell.lockWait.line).toBe(0.5);
    expect(cell.lockWait.pass).toBe(false);
    expect(cell.handoff.line).toBe(0.5);
    expect(cell.handoff.pass).toBe(true);
    expect(cell.holdP99Ms).toBe(2);
    expect(() => twoCopyCell({ conc: 32, runs: runs.slice(1), oneCopy: [], b1: [], fsyncP99Ms: 1, oneCopyLineMs: 4, reps: REPS })).toThrow(/not paired/);
  });

  it('LD-3: calls refused by a durable-wait timeout are reported, not fatal; any other refusal aborts', () => {
    const journal = (durableTimeouts: number) =>
      ({ state: 'ok', conflicts: { crossCopy: 0 }, durableTimeouts }) as unknown as CopyResult['journal'];
    const ok = copyResult(0, 0n, [], { refused: 2, journal: journal(2) });
    expect(unexplainedRefusals([ok, copyResult(1, 0n, [])])).toEqual([]);
    expect(unexplainedRefusals([copyResult(1, 0n, [], { refused: 3, journal: journal(2) })])).toEqual(['copy 1: 3 calls refused, 2 durable-wait timeouts']);
    expect(unexplainedRefusals([copyResult(0, 0n, [], { refused: 1 })])).toHaveLength(1);
  });

  it('LD-3: the one-busy-one-idle cell reports the idle copy’s added p99 and WB’s starvation rules', () => {
    const idle = (open: number, overtakes: number, longest: number): CopiesAnalysis => ({
      ...analysis(0, 5, 1),
      open: { n: 300, p50: 1, p99: open, max: longest },
      overtakes: { p99: overtakes, max: overtakes },
      longestOpenMs: longest,
    });
    const cell = busyIdleCell([
      { rep: 0, form: 'one-copy', analysis: idle(10, 0, 20) },
      { rep: 0, form: 'two-copies', analysis: idle(14, 1, 30) },
    ]);
    expect(cell.pairs).toEqual([expect.objectContaining({ rep: 0, oneCopyP99: 10, idleCopyP99: 14, addedMs: 4, overtakesP99: 1, longestIdleCallMs: 30 })]);
    expect(cell.starved).toBe(false);
    expect(busyIdleCell([{ rep: 0, form: 'one-copy', analysis: idle(10, 0, 20) }, { rep: 0, form: 'two-copies', analysis: idle(14, 2, 30) }]).starved).toBe(true);
    expect(busyIdleCell([{ rep: 0, form: 'one-copy', analysis: idle(10, 0, 20) }, { rep: 0, form: 'two-copies', analysis: idle(14, 0, 2500) }]).starved).toBe(true);
  });

  it('LD-3: a quick durable run starts two processes on one journal and reports lock wait and added p99', () => {
    expect(quickRun.status, quickRun.stderr.slice(-3000)).toBe(0);
    const report = reportOf(quickRun.stdout);
    const copies = report.copies as { twoCopy: Record<string, Record<string, unknown>>; runs: { cell: string; writers: number[]; copies: number }[] };
    const twoCopyRuns = copies.runs.filter((r) => r.cell === 'two-copy');
    expect(twoCopyRuns).toHaveLength(2);
    for (const run of twoCopyRuns) {
      expect(run.copies).toBe(2);
      // Two copies on one journal open two writers.
      expect(new Set(run.writers).size).toBe(2);
    }
    for (const n of ['N=1', 'N=32']) {
      const cell = copies.twoCopy[n]!;
      expect(cell.note).toBe('reported, not judged (D-19-45)');
      expect(cell.twoCopies_minus_oneCopy).toMatchObject({ hodgesLehmannMs: expect.any(Number) });
      expect(cell.twoCopies_minus_B1).toMatchObject({ hodgesLehmannMs: expect.any(Number), oneCopyLineMs: expect.any(Number) });
    }
    expect(quickRun.stdout).toMatch(/^\| two-copy \| board \| N=1 \| .* \| reported \(D-19-45\): /m);
    expect(quickRun.stdout).toMatch(/^\| two-copy \| board \| N=32 \| .* \| reported \(D-19-45\): /m);
    expect(quickRun.stdout).toMatch(/^two-copy \(reported, not judged; D-19-45\): N=1: two copies − one copy HL [\d.-]+ .*N=32: /m);
    // The quick run is never a judged verdict, and its copies cells never set the exit code.
    expect(report.judged).toBe(false);
    expect(quickRun.stdout).toMatch(/^durable G0′d − B1′ \(blocking, board limits .*N=1: .* not judged; N=32: .* not judged$/m);
  });

  it('T-M9 (CI confirmation): the two-copy cell reports lock-wait p99 against ½ fsync_p99 with I-worker, the wait strategy 19-01 chose', () => {
    expect(quickRun.status, quickRun.stderr.slice(-3000)).toBe(0);
    const report = reportOf(quickRun.stdout);
    const F = (report.fsync as { sessionP99Ms: number }).sessionP99Ms;
    const cells = (report.copies as { twoCopy: Record<string, { tm9: { waitStrategy: string; lineMs: number; lockWaitP99: unknown; handoffP99: unknown } }> }).twoCopy;
    for (const n of ['N=1', 'N=32']) {
      expect(cells[n]!.tm9.waitStrategy).toMatch(/^I-worker/);
      expect(cells[n]!.tm9.lineMs).toBeCloseTo(F / 2, 3);
      expect(cells[n]!.tm9.lockWaitP99).toMatchObject({ hl_ci: expect.stringMatching(/^[\d.]+ \[/) });
      expect(cells[n]!.tm9.handoffP99).toMatchObject({ hl_ci: expect.any(String) });
    }
    expect(quickRun.stdout).toMatch(/^T-M9 \(CI confirmation, reported; wait strategy I-worker, line ½ fsync_p99 = [\d.]+ ms\): N=1: lock-wait p99 HL [\d.]+ .*N=32: lock-wait p99 HL /m);
  });
});

describe('LD-4: self-test', () => {
  it('LD-4: the stub’s delay is the run’s limit plus the given ms', () => {
    expect(stubDelayBeyondLimit('board', 'G0d', 1, 0.2, 3)).toBeCloseTo(1 + 0.4 + 3, 9);
    expect(stubDelayBeyondLimit('board', 'Gpd', 32, 8, 3)).toBe(20 + 16 + 3);
    expect(() => stubDelayBeyondLimit('board', 'G0d', 1, 0.2, 0)).toThrow(/positive/);
  });

  it('LD-4: a stub adding 3 ms beyond the limit to every durable commit of G0′d makes the harness exit non-zero', () => {
    // Every G0′d call waits for at least one journal fsync, so every one takes longer than its limit plus 3 ms.
    expect(stubRun.status, stubRun.stderr.slice(-3000)).toBe(1);
    const line = stubRun.stdout.split('\n').find((l) => l.startsWith('durable G0′d − B1′ (blocking, board limits'));
    expect(line, stubRun.stdout.slice(-3000)).toMatch(/N=1: HL [\d.]+ ms \(95% CI [\d.]+–[\d.]+; limit [\d.]+ ms\) FAIL/);
    const [, hl, limit] = /N=1: HL ([\d.]+) ms \(95% CI [^;]+; limit ([\d.]+) ms\)/.exec(line!)!;
    expect(Number(hl)).toBeGreaterThan(Number(limit));
    expect(stubRun.stdout).toMatch(/^\| G0′d \| board \| N=1 \| .* \| FAIL \|$/m);
    // Gp′d ran unstubbed and was judged by the same code.
    expect(stubRun.stdout).toMatch(/^durable Gp′d − B1′ \(blocking, board limits .*N=1: HL .*N=32: HL /m);
    const report = reportOf(stubRun.stdout);
    expect(report.exitCode).toBe(1);
    expect(report.copies).toBe('skipped (--no-copies)');
    const runs = report.runs as { variant: string; fsyncStubMs: number }[];
    expect(runs.filter((r) => r.variant === 'G0d').every((r) => r.fsyncStubMs > 3)).toBe(true);
    expect(runs.filter((r) => r.variant === 'Gpd').every((r) => r.fsyncStubMs === 0)).toBe(true);
  });

  it('LD-4: a Gp′d miss alone exits 1 through the same verdict code', () => {
    // G0′d well within its board limits; Gp′d 3 ms past its N=1 limit (1.5 ms + 2 × 0.5 ms).
    const gpdMiss = runsWith({ G0d: { 1: 0.5, 32: 1 }, Gpd: { 1: 2.5 + 3, 32: 5 } });
    const j = judgeDurable('board', 0.5, gpdMiss, FULL, false);
    expect(j.verdicts.G0d.every((v) => v.status === 'PASS')).toBe(true);
    expect(j.verdicts.Gpd[0]!.status).toBe('FAIL');
    expect(j.exitCode).toBe(1);
  });

  describe('LD-4: the same stub reaches every Gp′d call (in process)', () => {
    let issuers: IssuerServer;
    let dir: string;
    beforeAll(async () => {
      issuers = await startIssuerServer();
      dir = mkdtempSync(join(tmpdir(), 'mcpack-ld4-'));
    });
    afterAll(async () => {
      await issuers.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('LD-4: with every journal fsync 25 ms slower, every Gp′d call takes at least that long, through the journal', async () => {
      const issuer = issuers.addIssuer('ld4');
      const verifier = await createOidcVerifier({ issuers: [{ issuer: issuer.issuer, audiences: [ENDPOINT] }], allowInsecureLocalhost: true });
      const token = issuer.mint({}, { aud: ENDPOINT, ttlSeconds: 600 });
      const harness = await makeGatedDurable({ issuerUrl: issuer.issuer, verifier, token }, { totalCalls: 10, durable: { dir, fsyncStubMs: 25 } });
      try {
        const flushes0 = harness.journalMetrics()!.flushes;
        for (let i = 0; i < 4; i++) {
          const t0 = performance.now();
          expect((await harness.call(i)).isError).toBeFalsy();
          // The timer may fire up to a millisecond early on the loop's clock.
          expect(performance.now() - t0).toBeGreaterThanOrEqual(24);
        }
        expect(harness.journalMetrics()!.flushes - flushes0).toBeGreaterThanOrEqual(4);
        expect(harness.writer()).toBe(1);
      } finally {
        await harness.close();
      }
    });
  });
});
