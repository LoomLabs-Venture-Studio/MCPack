/**
 * 19-16: durable latency (board Q4 (a), D-19-08; D-19-45). The durable
 * limits and verdict (LD-1), what can't give a judged verdict (LD-2), the
 * two-copy cell (LD-3, T-M9's CI confirmation) and the self-test that a slow
 * durable commit fails the harness (LD-4). No latency number is asserted:
 * the judged run is `latency-v2.ts --durable`, on the board's machine
 * (19-18) and with the CI ceilings in the `latency` job.
 *
 * One harness run is spawned, alone and never beside another spawn, through
 * the pinned tsx (`npx --no-install tsx`, as LC-3): a quick durable run with
 * the copies (LD-3, T-M9). A refusal its journal confirms (the harness exits
 * ENVIRONMENT_EXIT_CODE with an `invalid: environment` line; CTO decision,
 * Option B) skips those two tests with that reason, and nothing else does;
 * any other failure shows the child's whole stdout and stderr tails, its
 * signal and any spawn error (the floor job's silent exit, CI run
 * 48464653298). LD-4 runs in process on a stubbed journal (an `fsync` that
 * never touches the disk, on tmpfs where there is one), so no disk stall
 * reaches it; Gp′d's side is checked in process too.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statfsSync } from 'node:fs';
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
  cellDiskP99,
  cellLine,
  DURABLE_BASE,
  DURABLE_CONC,
  JUDGED_FSYNC_SAMPLES,
  durableCellKey,
  durableExitCode,
  durableJudgeability,
  durableLimit,
  durableVerdict,
  environmentLine,
  isInvalidCell,
  judgeDurable,
  makeGatedDurable,
  readEnvironmentRefusal,
  selfTestStubs,
  stubDelayBeyondLimit,
} from './harness/latency-gated.js';
import type { DurableRunFigures, LimitsProfile } from './harness/latency-gated.js';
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
import { SNAPSHOT_TEMP_FILE } from '../src/journal/compaction.js';
import { ENDPOINT, ENVIRONMENT_EXIT_CODE, closedLoop, diskFsyncFigures, makeBare, makeDurableNoPlan, r3, slowFsyncRawFs, slowWriteRawFs, timedFsyncRawFs } from './harness/latency-variants.js';
import type { DurableVariant } from './harness/latency-variants.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const REPS = 15;
/** Run p99s by repetition: B1′ at 1 ms, each durable variant at 1 ms plus its added ms at that N. */
const runsWith =
  (added: Readonly<Record<DurableVariant, Readonly<Record<number, number>>>>) =>
  (variant: 'B1' | DurableVariant, conc: number): number[] =>
    Array.from({ length: REPS }, (_, i) => 1 + (variant === 'B1' ? 0 : added[variant][conc]!) + i * 0.001);
const FULL = durableJudgeability({ quick: false, references: [{ n: 1000 }, { n: 1000 }] });
const shmIsTmpfs = process.platform === 'linux' && existsSync('/dev/shm') && statfsSync('/dev/shm').type >>> 0 === 0x01021994;

interface Spawned {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  /** A spawn error (`npx` not found, and the like), or null. */
  readonly error: string | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** The harness through the pinned tsx (`npx --no-install tsx`), as LC-3 runs it. */
function harness(args: readonly string[]): Promise<Spawned> {
  return new Promise((done) => {
    const child = spawn('npx', ['--no-install', 'tsx', 'test/harness/latency-v2.ts', ...args], { cwd: ROOT });
    let stdout = '';
    let stderr = '';
    let error: string | null = null;
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', (e) => (error = e.message));
    child.on('close', (status, signal) => done({ status, signal, error, stdout, stderr }));
  });
}

/** Everything about a spawned run that failed, for the assertion message: exit, signal, spawn error, both tails. */
function diagnosis(run: Spawned): string {
  return [
    `exit status ${String(run.status)}, signal ${String(run.signal)}, spawn error ${String(run.error)}`,
    `stdout (${run.stdout.length} chars, tail): ${run.stdout.slice(-4000) || '(empty)'}`,
    `stderr (${run.stderr.length} chars, tail): ${run.stderr.slice(-4000) || '(empty)'}`,
  ].join('\n');
}

/**
 * The reason to skip a test of the spawned run: only a refusal its journal
 * confirmed, which the harness reports with ENVIRONMENT_EXIT_CODE and an
 * `invalid: environment` line (CTO decision, Option B). Otherwise undefined.
 */
function environmentSkip(run: Spawned): string | undefined {
  if (run.status !== ENVIRONMENT_EXIT_CODE) return undefined;
  const line = run.stdout.split('\n').find((l) => l.startsWith('invalid: environment: '));
  return line === undefined ? undefined : `the run's disk stalled past the durable-wait timeout (${line})`;
}

/** The report: the JSON object that starts durable mode's stdout. */
function reportOf(stdout: string): Record<string, unknown> {
  const end = stdout.indexOf('\n}\n');
  if (end < 0) throw new Error(`no report in stdout: ${stdout.slice(0, 400)}`);
  return JSON.parse(stdout.slice(0, end + 2)) as Record<string, unknown>;
}

let quickRun: Spawned;

beforeAll(async () => {
  // Alone: no other spawn runs beside it (CTO decision 5).
  quickRun = await harness(['--durable', '--quick']);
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
    // durableLimit is the arithmetic both profiles share; which F the ci profile gives it is below.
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
    expect(judgeDurable('ci', 0.5, gpdFails, FULL, false, new Map(), cellRunsOf()).exitCode).toBe(0);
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

/** Each repetition's disk p99 and flushes per call, by cell. */
const cellRunsOf =
  (
    disk: (variant: DurableVariant, conc: number, rep: number) => number | undefined = () => 0.5,
    flushes = (conc: number): number => (conc === 1 ? 1 : 0.031),
    fsyncs = flushes,
  ) =>
  (variant: DurableVariant, conc: number): DurableRunFigures[] =>
    // The journal's flush time is there too, as on a real run; it must never be the allowance.
    Array.from({ length: REPS }, (_, rep) => ({ diskFsyncP99Ms: disk(variant, conc, rep), flushP99Ms: 500, flushesPerCall: flushes(conc), fsyncsPerCall: fsyncs(conc) }));

describe('LD-1: under ci the allowance is the disk’s during each cell’s own runs (board, 2026-12-26)', () => {
  /** G0′d at N=32 adds 80 ms: past 50 ms plus 2 × a quiet disk, within 50 ms plus 2 × a 20 ms one. */
  const slow = runsWith({ G0d: { 1: 1, 32: 80 }, Gpd: { 1: 1, 32: 5 } });
  const slowDisk = cellRunsOf((variant, conc, rep) => (variant === 'G0d' && conc === 32 ? 20 + rep * 0.01 : 0.5));

  it('LD-1: each cell has its own F, the median of its repetitions’ disk p99s', () => {
    const j = judgeDurable('ci', 0.5, slow, FULL, false, new Map(), slowDisk);
    expect(j.verdicts.G0d.map((v) => [v.conc, r3(v.limitMs), v.status])).toEqual([
      [1, 51, 'PASS'],
      [32, 90.14, 'PASS'],
    ]);
    expect(j.verdicts.Gpd.map((v) => r3(v.limitMs))).toEqual([151, 151]);
    expect(j.exitCode).toBe(0);
    // The same runs on a quiet disk fail, whatever the session's reference says.
    expect(judgeDurable('ci', 20, slow, FULL, false, new Map(), cellRunsOf()).exitCode).toBe(1);
  });

  it('LD-1: a missing or unusable disk figure fails loudly', () => {
    for (const bad of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const runs = cellRunsOf((_v, _c, rep) => (rep === 3 ? bad : 1));
      expect(() => judgeDurable('ci', 0.5, slow, FULL, false, new Map(), runs)).toThrow(/disk fsync p99 needs a finite number above 0/);
    }
    expect(() => judgeDurable('ci', 0.5, slow, FULL, false)).toThrow(/needs each cell’s own runs/);
    expect(() => judgeDurable('ci', 0.5, slow, FULL, false, new Map(), () => [])).toThrow(/finite number above 0/);
  });

  it('LD-1: flushes per call doubled fail the cell, though its latency is within the limit', () => {
    const fine = runsWith({ G0d: { 1: 0.5, 32: 1 }, Gpd: { 1: 1, 32: 5 } });
    // The most the recorded runs show passes.
    expect(judgeDurable('ci', 0.5, fine, FULL, false, new Map(), cellRunsOf(undefined, (c) => (c === 1 ? 1 : 0.032))).exitCode).toBe(0);
    for (const conc of [1, 32]) {
      const doubled = cellRunsOf(undefined, (c) => (c === 1 ? 1 : 0.031) * (c === conc ? 2 : 1));
      const j = judgeDurable('ci', 0.5, fine, FULL, false, new Map(), doubled);
      expect(j.exitCode).toBe(1);
      for (const v of [...j.verdicts.G0d, ...j.verdicts.Gpd]) expect(v.status).toBe(v.conc === conc ? 'FAIL' : 'PASS');
      expect(j.verdicts.G0d.find((v) => v.conc === conc)!.note).toMatch(/flushes a call and .*, over the limit of/);
      // board has no such limit.
      expect(judgeDurable('board', 0.5, fine, FULL, false, new Map(), doubled).exitCode).toBe(0);
    }
  });

  it('LD-1: the limits are 1.5 and 0.046 a call, for flushes and for fsyncs; at the limit passes, above it fails', () => {
    const fine = runsWith({ G0d: { 1: 0.5, 32: 1 }, Gpd: { 1: 1, 32: 5 } });
    const at = (n1: number, n32: number) => (c: number) => (c === 1 ? n1 : n32);
    const judge = (flushes: (c: number) => number, fsyncs: (c: number) => number) =>
      judgeDurable('ci', 0.5, fine, FULL, false, new Map(), cellRunsOf(undefined, flushes, fsyncs));
    const usual = at(1, 0.031);
    expect(judge(at(1.5, 0.046), at(1.5, 0.046)).exitCode).toBe(0);
    for (const over of [at(1.501, 0.031), at(1, 0.047)]) {
      expect(judge(over, usual).exitCode).toBe(1);
      // A second fsync for each flush shows in the fsyncs alone.
      expect(judge(usual, over).exitCode).toBe(1);
    }
    expect(judge(usual, at(2, 0.031)).verdicts.G0d[0]).toMatchObject({ status: 'FAIL', note: '2 fsyncs a call, over the limit of 1.5' });
  });

  it('LD-1: a run that is not judged reports flushes and fsyncs per call and never fails on them', () => {
    const fine = runsWith({ G0d: { 1: 0.5, 32: 1 }, Gpd: { 1: 1, 32: 5 } });
    const quick = durableJudgeability({ quick: true, references: [{ n: 200 }, { n: 200 }] });
    const j = judgeDurable('ci', 0.5, fine, quick, true, new Map(), cellRunsOf(undefined, () => 9));
    expect(j.exitCode).toBe(0);
    for (const v of [...j.verdicts.G0d, ...j.verdicts.Gpd]) expect(v).toMatchObject({ status: 'not judged', flushesPerCall: 9, fsyncsPerCall: 9 });
  });

  it('LD-1: a run’s disk figure is the p99 of its timed fsyncs, and every flush must have been timed', () => {
    const samples = Array.from({ length: 200 }, (_, i) => 200 - i);
    expect(diskFsyncFigures(samples, 200)).toEqual({ p99Ms: 199, fsyncs: 200 });
    expect(() => diskFsyncFigures(samples, 201)).toThrow('timed 200 journal fsyncs for 201 flushes');
    expect(() => diskFsyncFigures([], 0)).toThrow(/timed 0 journal fsyncs/);
  });

  it('LD-1: board takes the session’s F and never reads the cells’ runs', () => {
    const unread = (): never => {
      throw new Error('read');
    };
    const j = judgeDurable('board', 0.5, slow, FULL, false, new Map(), unread);
    expect(j).toStrictEqual(judgeDurable('board', 0.5, slow, FULL, false));
    expect(j.verdicts.G0d.map((v) => [v.limitMs, v.status])).toEqual([
      [2, 'PASS'],
      [3, 'FAIL'],
    ]);
    expect(j.verdicts.G0d[1]).not.toHaveProperty('flushesPerCall');
  });

  it('LD-1: a CI run recorded on a slow disk (G0′d, N=32, 15 repetitions)', () => {
    const b1 = [8.49, 9.118, 8.528, 9.209, 9.349, 10.168, 9.468, 8.502, 8.302, 8.309, 9.101, 10.159, 10.479, 10.539, 12.32];
    const g0d = [119.901, 241.571, 25.408, 36.293, 39.715, 162.127, 204.992, 159.814, 75.251, 64.76, 107.094, 98.311, 26.754, 152.505, 96.407];
    // Every repetition recorded 0.031 flushes a call. It did not record the fsync's own time, so the disk's p99 here is made up.
    const judge = (disk: number) =>
      judgeDurable('ci', 9.2184, (v, c) => (c === 32 && v === 'G0d' ? g0d : b1), FULL, false, new Map(), cellRunsOf(() => disk, (c) => (c === 1 ? 1 : 0.031)))
        .verdicts.G0d[1]!;
    // The allowance it was judged with, 2 x the idle disk's 9.2 ms, fails it; its p99s need a disk p99 past 40 ms.
    expect(judge(9.2184).status).toBe('FAIL');
    expect(judge(45).status).toBe('PASS');
  });

  it('LD-1: the cell’s line has every repetition’s figures', () => {
    const reps = [0, 1].map((rep) => ({ rep, p99: 10 + rep, baselineP99: 1 + rep, diskFsyncP99Ms: 3 + rep, flushP99Ms: 5 + rep, flushesPerCall: 0.031, fsyncsPerCall: 0.032 }));
    expect(cellLine('G0′d N=32', 57, reps)).toBe(
      'cell G0′d N=32 (limit 57 ms), reps 0 1 | p99 10 11 | B1′ p99 1 2 | disk fsync p99 3 4 | journal flush p99 5 6 | flushes a call 0.031 0.031 | fsyncs a call 0.032 0.032',
    );
  });
});

describe('LD-1: the disk’s time is the fsync alone', () => {
  const busy = (ms: number): void => {
    const until = performance.now() + ms;
    while (performance.now() < until);
  };
  /** A RawFs that touches no disk: fsync is a `ms` timer, during which `meanwhile` runs on the main thread. */
  const timed = async (ms: number, meanwhile: () => void): Promise<number> => {
    const samples: number[] = [];
    const inner = {
      ...slowFsyncRawFs(1, '/none'),
      open: async () => 7,
      close: async () => {},
      fsync: () => new Promise<void>((done) => (setImmediate(meanwhile), setTimeout(done, ms))),
    };
    const raw = timedFsyncRawFs(inner, '/journal', (x) => samples.push(x));
    await raw.fsync(await raw.open('/journal', 'r'));
    // Another file's fsync is not the journal's.
    await raw.close(7);
    await raw.fsync(7);
    expect(samples).toHaveLength(1);
    return samples[0]!;
  };

  it('LD-1: the journal’s fsyncs count under every name its file is opened under, a compaction’s too', async () => {
    let next = 0;
    const inner = { ...slowFsyncRawFs(1, '/none'), open: async () => ++next, close: async () => {}, fsync: async () => {} };
    const samples: number[] = [];
    const raw = timedFsyncRawFs(inner, '/dir/journal', (x) => samples.push(x));
    for (const path of ['/dir/journal', join('/dir', SNAPSHOT_TEMP_FILE), '/dir/journal.kept', '/dir']) await raw.fsync(await raw.open(path, 'r'));
    expect(samples).toHaveLength(2);
  });

  it('LD-1: the stubs slow a compaction’s new file too', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcpack-ld1-'));
    try {
      const journal = join(dir, 'journal');
      for (const raw of [slowFsyncRawFs(40, journal, { realFsync: false }), slowWriteRawFs(40, journal)]) {
        const fd = await raw.open(join(dir, SNAPSHOT_TEMP_FILE), 'w');
        const t0 = performance.now();
        await raw.write(fd, Buffer.from('x'), 0, 1, 0);
        await raw.fsync(fd);
        expect(performance.now() - t0).toBeGreaterThan(30);
        await raw.close(fd);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('LD-1: an idle wait counts; JavaScript on the main thread meanwhile does not', async () => {
    // A long wait: a main thread held up before it starts to idle eats into the figure.
    expect(await timed(500, () => {})).toBeGreaterThan(250);
    expect(await timed(40, () => busy(60))).toBeLessThan(20);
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

  it.skipIf(!shmIsTmpfs)('LD-2: the harness refuses a tmpfs --dir before any run', () => {
    const run = spawnSync('npx', ['--no-install', 'tsx', 'test/harness/latency-v2.ts', '--durable', '--quick', '--dir', '/dev/shm'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 120_000,
    });
    const why = `status ${String(run.status)}, signal ${String(run.signal)}, error ${String(run.error?.message)}\nstdout: ${run.stdout.slice(-2000)}\nstderr: ${run.stderr.slice(-2000)}`;
    expect(run.status, why).toBe(1);
    expect(run.stderr, why).toMatch(/refused \(LD-2\).*tmpfs/);
    expect(run.stdout).not.toMatch(/durable G0′d/);
  });
});

describe('LD-2: a refused durable run is invalid: environment, never a latency sample (CTO decision, Option B)', () => {
  const refusal = (durableTimeouts: number) => ({
    refusedCall: 16_020,
    refusedAfterMs: 2_001.5,
    journal: { flushes: 16_000, flushP99Ms: 1.2, flushMaxMs: 2_300, lockWaitMaxMs: 0.9, durableWaitP99Ms: 1.4, durableTimeouts },
  });

  it('LD-2: a refusal the journal counts is read and reported on one line; one it does not count is an error', () => {
    const r = readEnvironmentRefusal(refusal(1));
    expect(r).toEqual(refusal(1));
    expect(environmentLine('G0′d N=1', 0, r)).toBe(
      'invalid: environment: G0′d N=1 rep 0: call 16020 refused after 2001.5 ms (durable-wait timeout; the journal counted 1); ' +
        'flushes 16000, flush p99 1.2 ms, max 2300 ms, lock wait max 0.9 ms',
    );
    expect(() => readEnvironmentRefusal(refusal(0))).toThrow(/not an environment refusal/);
    expect(() => readEnvironmentRefusal({ ...refusal(1), refusedAfterMs: Number.NaN })).toThrow(/refusedAfterMs/);
    expect(() => readEnvironmentRefusal({ refusedCall: 1, refusedAfterMs: 1 })).toThrow(/needs/);
    expect(() => readEnvironmentRefusal({ ...refusal(1), journal: { ...refusal(1).journal, flushMaxMs: -1 } })).toThrow(/flushMaxMs/);
  });

  it('LD-2: an invalid cell is never judged or PASS; alone it exits ENVIRONMENT_EXIT_CODE, beside a FAIL 1', () => {
    expect(ENVIRONMENT_EXIT_CODE).toBe(4);
    const fine = runsWith({ G0d: { 1: 0.5, 32: 1 }, Gpd: { 1: 1, 32: 5 } });
    const invalid = new Map([[durableCellKey('G0d', 1), 'invalid: environment: G0′d N=1 rep 0: …']]);
    // p99s is never asked for an invalid cell (the refused run's repetition is missing).
    const asked: string[] = [];
    const tracking = (variant: 'B1' | DurableVariant, conc: number) => {
      asked.push(`${variant}@${conc}`);
      return fine(variant, conc);
    };
    const j = judgeDurable('board', 0.5, tracking, FULL, false, invalid);
    expect(asked).not.toContain('G0d@1');
    const cell = j.verdicts.G0d[0]!;
    expect(isInvalidCell(cell)).toBe(true);
    expect(cell).toMatchObject({ variant: 'G0d', conc: 1, status: 'invalid: environment', limitMs: 2, baseLimitMs: 1 });
    expect([...j.verdicts.G0d.slice(1), ...j.verdicts.Gpd].every((v) => v.status === 'PASS')).toBe(true);
    expect(j.exitCode).toBe(ENVIRONMENT_EXIT_CODE);
    // Beside a latency FAIL, the FAIL decides: exit 1.
    const gpdFails = runsWith({ G0d: { 1: 0.5, 32: 1 }, Gpd: { 1: 1, 32: 25 } });
    expect(judgeDurable('board', 0.5, gpdFails, FULL, false, invalid).exitCode).toBe(1);
    // Without invalid cells, nothing changes.
    expect(judgeDurable('board', 0.5, fine, FULL, false).exitCode).toBe(0);
  });

  it('LD-2: the two-copy cell does without its one-copy comparison when G0′d’s cell is invalid', () => {
    const runs = Array.from({ length: REPS }, (_, rep) => ({ rep, conc: 1, analysis: twoCopyAnalysis(10 + rep * 0.01) }));
    const cell = twoCopyCell({ conc: 1, runs, oneCopy: null, b1: Array.from({ length: REPS }, () => 5), fsyncP99Ms: 1, oneCopyLineMs: 3, reps: REPS });
    expect(cell.vsOneCopy).toBeNull();
    expect(cell.pairs[0]!.oneCopyP99).toBeNull();
    expect(cell.vsB1.hodgesLehmann).toBeGreaterThan(4);
  });
});

/** A minimal two-copy analysis with a pooled p99. */
function twoCopyAnalysis(p99: number): CopiesAnalysis {
  return {
    copies: 2,
    writers: [1, 2],
    complete: true,
    flushes: 1,
    e2e: { n: 1, p50: p99, p99, max: p99 },
    open: null,
    busy: null,
    lockWait: { n: 1, p50: 1, p99: 1, max: 1 },
    hold: { n: 1, p50: 1, p99: 1, max: 1 },
    handoff: null,
    overtakes: null,
    longestOpenMs: null,
    crossCopyConflicts: 0,
    refused: 0,
    durableTimeouts: 0,
    driftPpm: [0, 0],
  };
}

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
    expect(cell.vsOneCopy!.hodgesLehmann).toBeCloseTo(2, 6);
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

  it('LD-3: a quick durable run starts two processes on one journal and reports lock wait and added p99', (ctx) => {
    const skip = environmentSkip(quickRun);
    if (skip !== undefined) return ctx.skip(skip);
    expect(quickRun.status, diagnosis(quickRun)).toBe(0);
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
    // 19-16 prep: every run's client, the copies' included, used the harness client transport (the default).
    expect((report.session as { clientTransport: { kind: string } }).clientTransport.kind).toBe('harness');
    expect(quickRun.stdout).toMatch(/^client transport: harness$/m);
    // The quick run is never a judged verdict, and its copies cells never set the exit code.
    expect(report.judged).toBe(false);
    expect(quickRun.stdout).toMatch(/^durable G0′d − B1′ \(blocking, board limits .*N=1: .* not judged; N=32: .* not judged$/m);
  });

  it('T-M9 (CI confirmation): the two-copy cell reports lock-wait p99 against ½ fsync_p99 with I-worker, the wait strategy 19-01 chose', (ctx) => {
    const skip = environmentSkip(quickRun);
    if (skip !== undefined) return ctx.skip(skip);
    expect(quickRun.status, diagnosis(quickRun)).toBe(0);
    const report = reportOf(quickRun.stdout);
    const F = (report.fsync as { sessionP99Ms: number }).sessionP99Ms;
    const cells = (report.copies as { twoCopy: Record<string, { tm9: { waitStrategy: string; lineMs: number; lockWaitP99: unknown; handoffP99: unknown } }> }).twoCopy;
    for (const n of ['N=1', 'N=32']) {
      expect(cells[n]!.tm9.waitStrategy).toMatch(/^I-worker/);
      // The harness reports the line rounded, r3(F / 2), with F itself to 4 decimals. Compare it rounded the same way:
      // when F / 2 ends in 5 the rounding moves it by 0.0005 (F = 7.005 gives 3.5025 -> 3.503, off by
      // 0.000500000000000167), which toBeCloseTo(F / 2, 3) rejects: its tolerance is strictly under 0.0005. That
      // rejected about 2.7% of F values (the flake 19-15 found).
      expect(cells[n]!.tm9.lineMs).toBe(r3(F / 2));
      expect(cells[n]!.tm9.lockWaitP99).toMatchObject({ hl_ci: expect.stringMatching(/^[\d.]+ \[/) });
      expect(cells[n]!.tm9.handoffP99).toMatchObject({ hl_ci: expect.any(String) });
    }
    // 21C: under board the checked cell is judged like the others.
    expect(quickRun.stdout).toMatch(/^checked answers G0′h N=1 − B1′: .*; limit [\d.]+ ms, /m);
    expect(quickRun.stdout).toMatch(/^checked answers G0′h N=32 − B1′: .*; limit [\d.]+ ms, /m);
    expect(quickRun.stdout).toMatch(/^T-M9 \(CI confirmation, reported; wait strategy I-worker, line ½ fsync_p99 = [\d.]+ ms\): N=1: lock-wait p99 HL [\d.]+ .*N=32: lock-wait p99 HL /m);
  });
});

describe('LD-1: the ci run of the harness', () => {
  it('LD-1: a quick ci run logs each cell’s figures, with the disk’s time apart from the flush time', async (ctx) => {
    const run = await harness(['--durable', '--quick', '--limits', 'ci', '--no-copies']);
    const skip = environmentSkip(run);
    if (skip !== undefined) return ctx.skip(skip);
    expect(run.status, diagnosis(run)).toBe(0);
    const lines = run.stdout.split('\n').filter((l) => l.startsWith('cell '));
    expect(lines.map((l) => l.slice(5, l.indexOf(' (limit')))).toEqual(['G0′d N=1', 'G0′d N=32', 'Gp′d N=1', 'Gp′d N=32']);
    // 21C: the checked cell is reported under ci, one line per N, never judged.
    expect(run.stdout.match(/^checked answers G0′h N=\d+ .*; reported, not judged; .*flushes a call .*fsyncs a call .*$/gm)).toHaveLength(2);
    const figure = (line: string, name: string) => new RegExp(`\\| ${name} ([\\d. ]+?)( \\||$)`).exec(line)?.[1];
    for (const line of lines) expect(figure(line, 'disk fsync p99'), line).toBeDefined();
    // One caller at a time: every call needs a flush of its own, and every flush an fsync.
    for (const line of lines.filter((l) => l.includes(' N=1 '))) {
      const flushes = Number(figure(line, 'flushes a call'));
      expect(flushes, line).toBeGreaterThanOrEqual(0.9);
      expect(Number(figure(line, 'fsyncs a call')), line).toBeGreaterThanOrEqual(flushes);
    }
    expect(lines.some((l) => figure(l, 'disk fsync p99') !== figure(l, 'journal flush p99'))).toBe(true);
  }, 1_800_000);
});

describe('LD-4: self-test', () => {
  it('LD-4: the harness’s stub slows the fsync under board and MCPack’s write under ci', () => {
    expect(selfTestStubs('board', 7)).toEqual({ fsyncStubMs: 7 });
    expect(selfTestStubs('ci', 7)).toEqual({ fsyncStubMs: 0, writeStubMs: 7 });
    expect(selfTestStubs('ci', 0)).toEqual({ fsyncStubMs: 0 });
  });

  it('LD-4: the stub’s delay is the run’s limit plus the given ms', () => {
    expect(stubDelayBeyondLimit('board', 'G0d', 1, 0.2, 3)).toBeCloseTo(1 + 0.4 + 3, 9);
    expect(stubDelayBeyondLimit('board', 'Gpd', 32, 8, 3)).toBe(20 + 16 + 3);
    expect(() => stubDelayBeyondLimit('board', 'G0d', 1, 0.2, 0)).toThrow(/positive/);
  });

  it('LD-4: a Gp′d miss alone exits 1 through the same verdict code', () => {
    // G0′d well within its board limits; Gp′d 3 ms past its N=1 limit (1.5 ms + 2 × 0.5 ms).
    const gpdMiss = runsWith({ G0d: { 1: 0.5, 32: 1 }, Gpd: { 1: 2.5 + 3, 32: 5 } });
    const j = judgeDurable('board', 0.5, gpdMiss, FULL, false);
    expect(j.verdicts.G0d.every((v) => v.status === 'PASS')).toBe(true);
    expect(j.verdicts.Gpd[0]!.status).toBe('FAIL');
    expect(j.exitCode).toBe(1);
  });

  describe('LD-4: in process, on a stubbed journal (CTO decision 4)', () => {
    let issuers: IssuerServer;
    let root: string;
    beforeAll(async () => {
      issuers = await startIssuerServer();
      // tmpfs where there is one: with an fsync that never touches the disk, no disk stall reaches these runs.
      root = mkdtempSync(join(shmIsTmpfs ? '/dev/shm' : tmpdir(), 'mcpack-ld4-'));
    });
    afterAll(async () => {
      await issuers.close();
      rmSync(root, { recursive: true, force: true });
    });
    const identity = async (name: string) => {
      const issuer = issuers.addIssuer(name);
      const verifier = await createOidcVerifier({ issuers: [{ issuer: issuer.issuer, audiences: [ENDPOINT] }], allowInsecureLocalhost: true });
      return { issuerUrl: issuer.issuer, verifier, token: issuer.mint({}, { aud: ENDPOINT, ttlSeconds: 600 }) };
    };

    it('LD-4: a stub adding 3 ms beyond the limit to every durable commit of G0′d fails its verdict and the exit code', async () => {
      // A quick run's reference (F = 0.5 ms): G0′d's board limit at N=1 is 1 + 2 × 0.5 = 2 ms, so the stub is 5 ms.
      const F = 0.5;
      const delay = stubDelayBeyondLimit('board', 'G0d', 1, F, 3);
      expect(delay).toBe(5);
      const id = await identity('ld4-g0d');
      const b1: number[] = [];
      const g0d: number[] = [];
      for (let rep = 0; rep < 6; rep++) {
        // Paired by repetition, alternating order, as the harness runs them.
        const runB1 = async () => {
          const bare = await makeBare('L1');
          try {
            b1.push((await closedLoop((i) => bare.call(i), 1, 20, 150)).p99);
          } finally {
            await bare.close();
          }
        };
        const runG0d = async () => {
          const dir = join(root, `g0d-${rep}`);
          mkdirSync(dir);
          const g = await makeDurableNoPlan(id, { dir, fsyncStubMs: delay, stubbedJournal: true });
          try {
            g0d.push((await closedLoop((i) => g.call(i), 1, 20, 150)).p99);
          } finally {
            await g.close();
          }
        };
        if (rep % 2 === 0) {
          await runB1();
          await runG0d();
        } else {
          await runG0d();
          await runB1();
        }
      }
      // Every G0′d call waits for one stubbed fsync of 5 ms: each run's p99 is past the limit plus 3 ms.
      expect(g0d.every((p99) => p99 >= delay - 1)).toBe(true);
      const quick = durableJudgeability({ quick: true, references: [{ n: 200 }, { n: 200 }] });
      const v = durableVerdict('board', 'G0d', 1, F, b1, g0d, quick);
      expect(v.limitMs).toBe(2);
      expect(v.status).toBe('FAIL');
      expect(v.note).toMatch(/not judged .*past the limit/);
      expect(durableExitCode([v], quick, true)).toBe(1);
    }, 120_000);

    /** G0′d under ci at N=1 against B1′, with a stubbed journal and the given stubs, judged from its own disk figures. */
    const ciCell = async (name: string, stubs: { fsyncStubMs: number; writeStubMs?: number }) => {
      const id = await identity(name);
      const b1: number[] = [];
      const g0d: number[] = [];
      const disk: number[] = [];
      for (let rep = 0; rep < 6; rep++) {
        const bare = await makeBare('L1');
        try {
          b1.push((await closedLoop((i) => bare.call(i), 1, 2, 10)).p99);
        } finally {
          await bare.close();
        }
        const dir = join(root, `${name}-${rep}`);
        mkdirSync(dir);
        const samples: number[] = [];
        const g = await makeDurableNoPlan(id, { dir, ...stubs, stubbedJournal: true, onDiskFsync: (ms) => void samples.push(ms) });
        try {
          g0d.push((await closedLoop((i) => g.call(i), 1, 2, 10)).p99);
        } finally {
          await g.close();
        }
        disk.push(Math.max(...samples));
      }
      const F = cellDiskP99(disk.map((diskFsyncP99Ms) => ({ diskFsyncP99Ms, flushesPerCall: 1 })));
      return { F, g0d, verdict: durableVerdict('ci', 'G0d', 1, F, b1, g0d, FULL) };
    };

    it('LD-4: under ci a slow disk alone passes', async () => {
      // Every call waits 300 ms in fsync, far past the 50 ms ceiling and what a loaded machine adds; the disk's own time widens the limit.
      const { F, g0d, verdict } = await ciCell('ld4-ci-disk', { fsyncStubMs: 300 });
      expect(g0d.every((p99) => p99 >= 299)).toBe(true);
      expect(F).toBeGreaterThan(150);
      expect(verdict.status).toBe('PASS');
    }, 120_000);

    it('LD-4: under ci the same delay in MCPack’s own code under the lock fails', async () => {
      // The delay is large beside what a loaded machine adds, and the stubbed fsync long enough to be timed above 0.
      const { F, verdict } = await ciCell('ld4-ci-code', { fsyncStubMs: 20, writeStubMs: 300 });
      // Were the delay counted as disk, F would be at least all of it.
      expect(F).toBeLessThan(150);
      expect(verdict.status).toBe('FAIL');
    }, 120_000);

    it('LD-4: a durable run’s disk figure is its fsync time, not the journal’s flush time', async () => {
      const { issuerUrl, token } = await identity('ld4-child');
      const dir = mkdtempSync(join(tmpdir(), 'mcpack-ld4-child-'));
      try {
        const spec = { workload: 'W1', layer: 'L1', variant: 'G0d', conc: 1, rep: 0, warm: 2, measured: 10, identity: { issuerUrl, token } };
        const child = spawn('npx', ['--no-install', 'tsx', 'test/harness/latency-v2-run.ts'], { cwd: ROOT });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
        child.stdin.end(JSON.stringify({ ...spec, durable: { dir, fsyncStubMs: 0, writeStubMs: 1000, statProbe: false, timeDisk: true } }));
        const status = await new Promise((done) => child.on('close', done));
        expect(status, stderr).toBe(0);
        const result = JSON.parse(stdout) as { diskFsyncP99Ms: number; journal: { flushP99Ms: number } };
        expect(result.journal.flushP99Ms).toBeGreaterThanOrEqual(999);
        expect(result.diskFsyncP99Ms).toBeGreaterThan(0);
        // No fixed bound: a real disk can take any time. Each flush time holds the 1,000 ms write stub and its fsync, so
        // the disk figure, the fsync alone, is far below it. Were it the flush time, it would hold the stub too. The one fsync
        // outside a flush (opening the journal) is why the margin is half the stub: it would have to be 500 ms slower than
        // every flush's fsync to fail this. Under 100 samples each p99 is the maximum.
        expect(result.diskFsyncP99Ms).toBeLessThan(result.journal.flushP99Ms - 500);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120_000);

    it('LD-4: with every journal fsync 25 ms slower, every Gp′d call takes at least that long, through the journal', async () => {
      const dir = join(root, 'gpd');
      mkdirSync(dir);
      const harness = await makeGatedDurable(await identity('ld4-gpd'), { totalCalls: 10, durable: { dir, fsyncStubMs: 25, stubbedJournal: true } });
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
