/**
 * T-M9 (plan 19-01): the lock-handoff decision test's orchestrator. The rule
 * is pre-registered in 19-TM9-lock-handoff.md, which must be read with this
 * file. In short:
 * - Six variants share one journal writer (writer.ts); only the wait for the
 *   write lock differs: B, I-poll, I-spin, I-bell, I-worker (strategies.ts)
 *   and II (relay.ts).
 * - Workloads WU1, WU2, WA, WB, WC, WD and WD-d at L1, plus WA and WB at the
 *   commit-loop layer.
 * - Judged: WA and WB at L1, 15 repetitions. Reported: the rest, in
 *   repetitions 0, 3, 6, 9 and 12.
 * - Every run is fresh processes (copy.ts: the copies, and the gate for II),
 *   in alternating order.
 * - The fsync reference (fsync-reference.ts) runs before the session and
 *   after every repetition; F is the median of the references' p99s.
 * - The verdicts and the decision come from rule.ts.
 *
 * Before measuring, the orchestrator:
 * - refuses a session directory on tmpfs, ramfs, 9p, overlayfs or a network
 *   filesystem (`statfs`; TM9-2);
 * - for a judged platform label, refuses unless Node is 22.23.3 and the tree
 *   is clean, and on the board machine unless the machine is idle.
 *
 * After every run, it reads the journal (header and payload checksums,
 * sequence continuity) and checks that no two lock holds overlap and that
 * every lock connection had busy_timeout 0. Any failure aborts the session:
 * it would mean exclusion broke.
 *
 * Two rules are applied to every session:
 * - v1: the registration's §9;
 * - v2: Amendment 1, board option A (2026-12-09). It judges the handoff
 *   delay, from the first release by another copy while a copy waited to
 *   its acquisition, against half of fsync_p99 on WA and WB.
 * Both rules' rows are reported. `--combine` re-applies both rules to the
 * judged reports of several platforms and prints the rows and decisions.
 *
 * The report has no absolute path and no host name. By default it goes
 * outside the repo (the OS temp directory); `--out` picks the file.
 *
 * Usage:
 *   npx tsx test/harness/lock-handoff/run.ts --platform board-machine|linux-ci|macos [--dir D] [--out F]
 *   npx tsx test/harness/lock-handoff/run.ts --quick [--self-check] [--cells WA,WB] [--dir D] [--out F]
 *   npx tsx test/harness/lock-handoff/run.ts --combine REPORT.json [REPORT.json …] [--drop-reps PLATFORM=R[,R…]]
 * `--drop-reps` is analysis only: it recomputes that platform's verdicts from
 * its recorded runs without the listed repetitions (the CTO's sensitivity
 * check for a disturbed repetition, 2026-12-09). It never replaces the
 * registered result.
 * `--quick` is a smoke run (1 repetition, short runs) and never judged.
 * `--self-check` adds:
 *   - a cross-process lock check (exclusion, and no lock left after a failed
 *     attempt);
 *   - a full chain check of every run's journal;
 *   and exits 1 if anything fails.
 *
 * @since v2.0 (Phase 19, plan 19-01)
 */

import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { arch, cpus, loadavg, release, tmpdir, totalmem, type as osType } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { hodgesLehmann } from '../stats.js';
import { containsLocalPath } from '../latency-child-check.js';
import { fsyncReference, REFERENCE_SAMPLES } from '../fsync-reference.js';
import type { FsyncReference } from '../fsync-reference.js';
import { checkJournal } from './writer.js';
import type { JournalCheck } from './writer.js';
import { initLockDatabase, STRATEGIES } from './strategies.js';
import type { StrategyId } from './strategies.js';
import { socketDirectory } from './relay.js';
import type { Layer, ProcessResult, ProcessSpec, Summary, Variant, Workload } from './copy.js';
import { DECISION_BOARD, JUDGED_REPS, PLATFORMS, REQUIRED_PLATFORMS, decide, decideV2, judgeHandoff, judgeII, judgeWA, judgeWB } from './rule.js';
import type {
  Decision,
  DecisionV2,
  HandoffVerdict,
  IiVerdict,
  Platform,
  PlatformVerdicts,
  PlatformVerdictsV2,
  RequiredPlatform,
  WaVerdict,
  WbVerdict,
} from './rule.js';

// ─── Constants of the registration ──────────────────────────────────────────

export const JUDGED_NODE = 'v22.23.3';
export const VARIANT_ORDER: readonly Variant[] = ['B', 'I-poll', 'I-spin', 'I-bell', 'I-worker', 'II'];
export const REPORTED_REPS: readonly number[] = [0, 3, 6, 9, 12];
/** A run that has not finished its measured calls this long after `measure` (or its warm-up after `warm`) is incomplete. */
export const RUN_DEADLINE_MS = 300_000;
/** A child that does not answer `stop` (or start) within this is killed, and the session aborts. */
export const CHILD_GRACE_MS = 60_000;
export const BOARD_LOAD_LIMIT = 1.5;

export interface Counts {
  readonly closedWarm: number;
  readonly closedMeasured: number;
  readonly openWarm: number;
  readonly openMeasured: number;
  readonly intervalMs: number;
  readonly referenceSamples: number;
}
export const FULL_COUNTS: Counts = { closedWarm: 2000, closedMeasured: 5000, openWarm: 20, openMeasured: 300, intervalMs: 100, referenceSamples: REFERENCE_SAMPLES };
export const QUICK_COUNTS: Counts = { closedWarm: 200, closedMeasured: 1000, openWarm: 3, openMeasured: 20, intervalMs: 100, referenceSamples: 200 };

export type CellId = 'WA' | 'WB' | 'WU1' | 'WU2' | 'WC' | 'WD' | 'WD-d' | 'WA-loop' | 'WB-loop';
interface CellDef {
  readonly id: CellId;
  readonly workload: Workload;
  readonly layer: Layer;
  readonly judged: boolean;
  readonly variants: readonly Variant[];
}
export const JUDGED_CELLS: readonly CellDef[] = [
  { id: 'WA', workload: 'WA', layer: 'L1', judged: true, variants: VARIANT_ORDER },
  { id: 'WB', workload: 'WB', layer: 'L1', judged: true, variants: VARIANT_ORDER },
];
export const REPORTED_CELLS: readonly CellDef[] = [
  { id: 'WU1', workload: 'WU1', layer: 'L1', judged: false, variants: VARIANT_ORDER },
  { id: 'WU2', workload: 'WU2', layer: 'L1', judged: false, variants: VARIANT_ORDER },
  { id: 'WC', workload: 'WC', layer: 'L1', judged: false, variants: VARIANT_ORDER },
  { id: 'WD', workload: 'WD', layer: 'L1', judged: false, variants: VARIANT_ORDER },
  { id: 'WD-d', workload: 'WD-d', layer: 'L1', judged: false, variants: ['B'] },
  { id: 'WA-loop', workload: 'WA', layer: 'loop', judged: false, variants: VARIANT_ORDER },
  { id: 'WB-loop', workload: 'WB', layer: 'loop', judged: false, variants: VARIANT_ORDER },
];

/** One copy's load (19-TM9-lock-handoff.md §5). */
export type CopyShape = Pick<ProcessSpec, 'closedWorkers' | 'closedWarm' | 'closedTarget' | 'opener' | 'wd'>;

/** The copies of one run of `workload` in `variant`; for B, the baseline at the same total concurrency. */
export function copyShapes(workload: Workload, variant: Variant, c: Counts): CopyShape[] {
  const wd = workload === 'WD' ? { turn: 'enqueue' as const } : workload === 'WD-d' ? { turn: 'durable' as const } : null;
  const closed = (workers: number): CopyShape => ({ closedWorkers: workers, closedWarm: c.closedWarm, closedTarget: c.closedMeasured, opener: null, wd });
  const times = (n: number, workers: number): CopyShape[] => Array.from({ length: n }, () => closed(workers));
  const opener = { warm: c.openWarm, target: c.openMeasured, intervalMs: c.intervalMs };
  const base = variant === 'B';
  switch (workload) {
    case 'WU1':
      return [closed(1)];
    case 'WU2':
      return base ? [closed(2)] : times(2, 1);
    case 'WA':
      return base ? [closed(32)] : times(2, 16);
    case 'WC':
      return base ? [closed(32)] : times(4, 8);
    case 'WD':
    case 'WD-d':
      return base ? [closed(32)] : times(2, 16);
    case 'WB':
      return base
        ? [{ closedWorkers: 32, closedWarm: c.closedWarm, closedTarget: null, opener, wd: null }]
        : [
            { closedWorkers: 32, closedWarm: c.closedWarm, closedTarget: null, opener: null, wd: null },
            { closedWorkers: 0, closedWarm: 0, closedTarget: null, opener, wd: null },
          ];
  }
}

export interface PlannedRun {
  readonly kind: 'run';
  readonly rep: number;
  readonly cell: CellId;
  readonly workload: Workload;
  readonly layer: Layer;
  readonly variant: Variant;
  readonly judged: boolean;
}
export type PlanStep = PlannedRun | { readonly kind: 'reference'; readonly after: number | 'start' };

/**
 * The session's order (§8): per repetition, judged cells WA then WB (even)
 * or WB then WA (odd), variants B → II (even) or II → B (odd); reported
 * cells in their repetitions with the same alternation; an fsync reference
 * before the session and after every repetition.
 */
export function sessionPlan(reps: number, reportedReps: readonly number[], cells: readonly CellId[] | null = null): PlanStep[] {
  const steps: PlanStep[] = [{ kind: 'reference', after: 'start' }];
  const keep = (c: CellDef): boolean => cells === null || cells.includes(c.id);
  for (let rep = 0; rep < reps; rep++) {
    const even = rep % 2 === 0;
    const order = (xs: readonly CellDef[]): CellDef[] => (even ? [...xs] : [...xs].reverse());
    const cellsThisRep = [...order(JUDGED_CELLS), ...(reportedReps.includes(rep) ? order(REPORTED_CELLS) : [])].filter(keep);
    for (const cell of cellsThisRep) {
      const variants = even ? cell.variants : [...cell.variants].reverse();
      for (const variant of variants) {
        steps.push({ kind: 'run', rep, cell: cell.id, workload: cell.workload, layer: cell.layer, variant, judged: cell.judged });
      }
    }
    steps.push({ kind: 'reference', after: rep });
  }
  return steps;
}

// ─── Filesystem check (TM9-2) ───────────────────────────────────────────────

/** Refused `statfs` types on Linux (19-TM9-lock-handoff.md §11; magic numbers from linux/magic.h). */
export const REFUSED_FILESYSTEMS: ReadonlyMap<number, string> = new Map([
  [0x01021994, 'tmpfs'],
  [0x858458f6, 'ramfs'],
  [0x01021997, '9p'],
  [0x794c7630, 'overlayfs'],
  [0x6969, 'nfs'],
  [0x517b, 'smb'],
  [0xff534d42, 'cifs'],
  [0xfe534d42, 'smb2'],
  [0x65735546, 'fuse'],
  [0x00c36400, 'ceph'],
  [0x5346414f, 'afs'],
]);
const LOCAL_FILESYSTEMS: ReadonlyMap<number, string> = new Map([
  [0xef53, 'ext4'],
  [0x58465342, 'xfs'],
  [0x9123683e, 'btrfs'],
  [0x2fc12fc1, 'zfs'],
]);

export interface DirectoryType {
  readonly type: string;
  readonly name: string;
}

/**
 * Checks the session directory's filesystem. On Linux it throws for a
 * refused type; elsewhere (macOS gives no Linux magic number) it records
 * the number and refuses nothing. `statfs` is injectable for TM9-2.
 */
export function checkSessionDirectory(
  dir: string,
  opts: { readonly platform?: NodeJS.Platform; readonly statfs?: (path: string) => { readonly type: number } } = {},
): DirectoryType {
  const platform = opts.platform ?? process.platform;
  const type = (opts.statfs ?? statfsSync)(dir).type >>> 0;
  const hex = `0x${type.toString(16).padStart(4, '0')}`;
  if (platform !== 'linux') return { type: hex, name: `${platform} (not checked by type)` };
  const refused = REFUSED_FILESYSTEMS.get(type);
  if (refused !== undefined) {
    throw new Error(`lock-handoff: refused: the session directory is on ${refused} (${hex}); use a local disk (19-TM9-lock-handoff.md §11)`);
  }
  return { type: hex, name: LOCAL_FILESYSTEMS.get(type) ?? 'other local' };
}

// ─── Flush analysis ─────────────────────────────────────────────────────────

/** One flush on the session's common clock (ns), with its process. */
export interface Flush {
  readonly proc: number;
  readonly ready: number;
  readonly acquired: number;
  readonly releasing: number;
  readonly released: number;
  readonly attempts: number;
}

/** First index in sorted `xs` with xs[i] > x. */
function upperBound(xs: Float64Array, x: number): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (xs[mid]! <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Overtakes per flush: acquisitions by any process strictly after the
 * flush was ready and before it acquired. A process has one flush in
 * flight, so none of them are its own.
 */
export function overtakeCounts(flushes: readonly Flush[]): number[] {
  const acq = Float64Array.from(flushes.map((f) => f.acquired)).sort();
  return flushes.map((f) => {
    const lo = upperBound(acq, f.ready);
    const hi = upperBound(acq, f.acquired - 1);
    return Math.max(0, hi - lo);
  });
}

/** Handoffs (ns): for each flush that waited, its acquisition minus the latest release by another process before it. */
export function handoffs(flushes: readonly Flush[]): number[] {
  const rel = [...flushes].sort((a, b) => a.releasing - b.releasing);
  const times = Float64Array.from(rel.map((f) => f.releasing));
  const out: number[] = [];
  for (const f of flushes) {
    if (f.attempts <= 1) continue;
    let i = upperBound(times, f.acquired) - 1;
    while (i >= 0 && rel[i]!.proc === f.proc) i--;
    if (i >= 0) out.push(f.acquired - rel[i]!.releasing);
  }
  return out;
}

/**
 * v2's handoff delays (Amendment 1 §A1.3): for each flush whose copy was
 * waiting while another copy released, its acquisition minus the first such
 * release (the holder's `releasing` stamp). Overtaking holds therefore
 * count. Flushes that found the lock free, or saw no release, give none.
 */
export function handoffDelays(flushes: readonly Flush[]): { readonly index: number; readonly ns: number }[] {
  const rel = flushes.map((f) => ({ t: f.releasing, proc: f.proc })).sort((a, b) => a.t - b.t);
  const times = Float64Array.from(rel.map((r) => r.t));
  const out: { index: number; ns: number }[] = [];
  flushes.forEach((f, index) => {
    let j = upperBound(times, f.ready);
    while (j < rel.length && rel[j]!.t < f.acquired && rel[j]!.proc === f.proc) j++;
    if (j < rel.length && rel[j]!.t < f.acquired) out.push({ index, ns: f.acquired - rel[j]!.t });
  });
  return out;
}

/** The first pair of lock holds that overlap in time, or null: holds sorted by acquisition must each end before the next begins. */
export function overlappingHolds(flushes: readonly Flush[]): [Flush, Flush] | null {
  const byStart = [...flushes].sort((a, b) => a.acquired - b.acquired);
  for (let i = 1; i < byStart.length; i++) {
    const prev = byStart[i - 1]!;
    const next = byStart[i]!;
    if (next.acquired < prev.releasing) return [prev, next];
  }
  return null;
}

/** The median: the middle value, or the mean of the two middle values (as stats.ts). Used for F (§7). */
export function median(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Floor-index percentile (latency-variants.ts). */
export function percentile(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
}

const r3 = (x: number): number => Math.round(x * 1000) / 1000;
const r4 = (x: number): number => Math.round(x * 10_000) / 10_000;

/** A summary in ms of values in ns. */
function nsSummary(ns: readonly number[]): Summary | null {
  if (ns.length === 0) return null;
  const ms = ns.map((x) => x / 1e6);
  const mean = ms.reduce((s, x) => s + x, 0) / ms.length;
  return {
    n: ms.length,
    p50: r4(percentile(ms, 0.5)),
    p95: r4(percentile(ms, 0.95)),
    p99: r4(percentile(ms, 0.99)),
    p999: r4(percentile(ms, 0.999)),
    max: r4(Math.max(...ms)),
    mean: r4(mean),
  };
}

/** A child's µs summary, in ms. */
function usToMs(s: Summary | null): Summary | null {
  if (s === null) return null;
  return { n: s.n, p50: r4(s.p50 / 1000), p95: r4(s.p95 / 1000), p99: r4(s.p99 / 1000), p999: r4(s.p999 / 1000), max: r4(s.max / 1000), mean: r4(s.mean / 1000) };
}

function usSamplesSummary(us: readonly number[]): Summary | null {
  return nsSummary(us.map((x) => x * 1000));
}

/** Every process's flushes on one clock: offsets from the smallest base. */
export function commonFlushes(results: readonly ProcessResult[]): Flush[] {
  const withLog = results.filter((r) => r.flushes.ready.length > 0);
  if (withLog.length === 0) return [];
  const bases = withLog.map((r) => BigInt(r.flushes.base));
  const min = bases.reduce((a, b) => (b < a ? b : a));
  const out: Flush[] = [];
  withLog.forEach((r, k) => {
    const shift = Number(bases[k]! - min);
    const l = r.flushes;
    for (let i = 0; i < l.ready.length; i++) {
      out.push({
        proc: r.index,
        ready: l.ready[i]! + shift,
        acquired: l.acquired[i]! + shift,
        releasing: l.releasing[i]! + shift,
        released: l.released[i]! + shift,
        attempts: l.attempts[i]!,
      });
    }
  });
  return out;
}

// ─── Run records ────────────────────────────────────────────────────────────

export interface RunRecord {
  readonly seq: number;
  readonly rep: number;
  readonly cell: CellId;
  readonly workload: Workload;
  readonly layer: Layer;
  readonly variant: Variant;
  readonly judged: boolean;
  readonly copies: number;
  readonly complete: boolean;
  readonly incomplete: string | null;
  readonly loadBefore: readonly number[];
  readonly processWallMs: number;
  /** End to end (ms): pooled measured calls; in WB, copy B's (or the baseline caller's) calls. */
  readonly e2e: Summary | null;
  /** WB only: the busy copy's calls in the window (ms). */
  readonly e2eBusy: Summary | null;
  /** Lock wait (ms) over every counted flush; in WB, also copy B's alone. */
  readonly lockWait: Summary | null;
  readonly lockWaitB: Summary | null;
  readonly hold: Summary | null;
  readonly handoff: Summary | null;
  /** v2 (Amendment 1): handoff delays (ms), pooled over every copy, and copy B's alone in WB; null when none qualified. */
  readonly handoffDelay: Summary | null;
  readonly handoffDelayB: Summary | null;
  readonly overtakes: { readonly p99: number; readonly max: number; readonly mean: number } | null;
  readonly overtakesB: { readonly p99: number; readonly max: number; readonly mean: number } | null;
  readonly flushes: number;
  /** Per process (copies, then the gate): calls made in the whole run and flushes counted. */
  readonly callsPerProcess: readonly number[];
  readonly flushesPerProcess: readonly number[];
  readonly conflicts: number;
  readonly cpuPct: readonly number[];
  readonly driftPpm: readonly number[];
  readonly journal: JournalCheck;
}

function overtakeSummary(counts: readonly number[]): RunRecord['overtakes'] {
  if (counts.length === 0) return null;
  return { p99: percentile(counts, 0.99), max: Math.max(...counts), mean: r3(counts.reduce((s, x) => s + x, 0) / counts.length) };
}

/** Builds a run's record from its processes' results; throws if exclusion or busy_timeout is wrong. */
export function analyseRun(
  planned: PlannedRun,
  seq: number,
  results: readonly ProcessResult[],
  extra: { complete: boolean; incomplete: string | null; loadBefore: number[]; processWallMs: number; journal: JournalCheck },
): RunRecord {
  const copies = results.filter((r) => r.role === 'copy');
  for (const r of results) {
    if (r.busyTimeoutMs !== null && r.busyTimeoutMs !== 0) {
      throw new Error(`lock-handoff: ${planned.cell}/${planned.variant}: a lock connection had busy_timeout ${r.busyTimeoutMs} (TM9-4)`);
    }
  }
  const flushes = commonFlushes(results);
  const overlap = overlappingHolds(flushes);
  if (overlap) throw new Error(`lock-handoff: ${planned.cell}/${planned.variant} rep ${planned.rep}: two lock holds overlap; exclusion broke`);
  const overtakes = overtakeCounts(flushes);
  const delays = handoffDelays(flushes);
  const isWb = planned.workload === 'WB';
  const callerIndex = planned.variant === 'B' ? 0 : 1;
  const bFlushIdx = isWb && planned.variant !== 'B' && planned.variant !== 'II' ? flushes.map((f, i) => (f.proc === callerIndex ? i : -1)).filter((i) => i >= 0) : [];
  const pooledClosed = copies.flatMap((r) => r.closed.samples ?? []);
  const caller = copies.find((r) => r.index === callerIndex);
  const busy = copies.find((r) => r.index === 0);
  return {
    seq,
    rep: planned.rep,
    cell: planned.cell,
    workload: planned.workload,
    layer: planned.layer,
    variant: planned.variant,
    judged: planned.judged,
    copies: copies.length,
    complete: extra.complete,
    incomplete: extra.incomplete,
    loadBefore: extra.loadBefore,
    processWallMs: extra.processWallMs,
    e2e: isWb ? usSamplesSummary(caller?.open.samples ?? []) : usSamplesSummary(pooledClosed),
    e2eBusy: isWb ? usToMs(busy?.closed.summary ?? null) : null,
    lockWait: nsSummary(flushes.map((f) => f.acquired - f.ready)),
    lockWaitB: bFlushIdx.length > 0 ? nsSummary(bFlushIdx.map((i) => flushes[i]!.acquired - flushes[i]!.ready)) : null,
    hold: nsSummary(flushes.map((f) => f.released - f.acquired)),
    handoff: nsSummary(handoffs(flushes)),
    handoffDelay: nsSummary(delays.map((d) => d.ns)),
    handoffDelayB: bFlushIdx.length > 0 ? nsSummary(delays.filter((d) => flushes[d.index]!.proc === callerIndex).map((d) => d.ns)) : null,
    overtakes: overtakeSummary(overtakes),
    overtakesB: bFlushIdx.length > 0 ? overtakeSummary(bFlushIdx.map((i) => overtakes[i]!)) : null,
    flushes: flushes.length,
    callsPerProcess: results.map((r) => r.calls.total),
    flushesPerProcess: results.map((r) => r.flushes.ready.length),
    conflicts: results.reduce((s, r) => s + r.conflicts, 0),
    cpuPct: results.map((r) => (r.cpu.wallMs > 0 ? r3(((r.cpu.userMs + r.cpu.systemMs) / r.cpu.wallMs) * 100) : 0)),
    driftPpm: results.map((r) => r.drift.ppm),
    journal: extra.journal,
  };
}

// ─── Verdicts from records ──────────────────────────────────────────────────

const byRep = (runs: readonly RunRecord[], cell: CellId, variant: Variant): RunRecord[] =>
  runs.filter((r) => r.cell === cell && r.variant === variant).sort((a, b) => a.rep - b.rep);

/** Paired p99 differences by repetition (treatment − baseline); NaN where either is missing. */
function pairedP99(runs: readonly RunRecord[], cell: CellId, variant: Variant): number[] {
  const base = new Map(byRep(runs, cell, 'B').map((r) => [r.rep, r.e2e?.p99 ?? Number.NaN]));
  return byRep(runs, cell, variant).map((r) => (r.e2e?.p99 ?? Number.NaN) - (base.get(r.rep) ?? Number.NaN));
}

/** The judged cells' verdicts for one session (rule.ts). */
export function sessionVerdicts(runs: readonly RunRecord[], fsyncP99Ms: number, reps: number): PlatformVerdicts {
  const complete = (cell: CellId, variant: Variant): boolean =>
    byRep(runs, cell, variant).every((r) => r.complete) && byRep(runs, cell, 'B').every((r) => r.complete);
  const wa = {} as Record<StrategyId, WaVerdict>;
  const wb = {} as Record<StrategyId, WbVerdict>;
  for (const v of STRATEGIES) {
    wa[v] = judgeWA(
      byRep(runs, 'WA', v).map((r) => r.lockWait?.p99 ?? Number.NaN),
      fsyncP99Ms,
      { complete: byRep(runs, 'WA', v).every((r) => r.complete), reps },
    );
    const wbRuns = byRep(runs, 'WB', v);
    wb[v] = judgeWB(
      pairedP99(runs, 'WB', v),
      wbRuns.map((r) => r.overtakesB?.p99 ?? Number.NaN),
      wbRuns.map((r) => r.e2e?.max ?? Number.NaN),
      fsyncP99Ms,
      { complete: complete('WB', v), reps },
    );
  }
  const ii: IiVerdict = judgeII(pairedP99(runs, 'WA', 'II'), fsyncP99Ms, { complete: complete('WA', 'II'), reps });
  return { fsyncP99Ms, wa, wb, ii };
}

const fmt = (x: number | null | undefined): string => (x === null || x === undefined || !Number.isFinite(x) ? 'unbounded' : r3(x).toFixed(3));

/** The result rows of 19-TM9-lock-handoff.md §13 for one platform. */
export function resultRows(platform: Platform, v: PlatformVerdicts): string[] {
  const rows: string[] = [];
  for (const s of STRATEGIES) {
    const a = v.wa[s];
    rows.push(`| WA | ${platform} | ${s} | ${fmt(a.lockWait?.ci.upper)} | ${fmt(a.line)} | ${a.pass ? 'PASS' : 'FAIL'} |`);
  }
  for (const s of STRATEGIES) {
    const b = v.wb[s];
    rows.push(
      `| WB | ${platform} | ${s} | ${fmt(b.added?.ci.upper)} | ${fmt(b.addedLine)} | ${fmt(b.overtakes?.ci.upper)} | ${fmt(b.longestMs)} | ${b.pass ? 'PASS' : 'FAIL'} |`,
    );
  }
  rows.push(`| (ii) | ${platform} | II | ${fmt(v.ii.added?.ci.upper)} | ${fmt(v.ii.line)} | ${v.ii.meets ? 'MEETS' : 'MISSES'} |`);
  return rows;
}

/**
 * v2's verdicts for one session (Amendment 1 §A1.3–§A1.4): per run, the p99
 * handoff delay (WA pooled over both copies, WB copy B's), 0 when no flush
 * qualified; PASS if every run is complete and the upper bound ≤ F / 2.
 */
export function sessionVerdictsV2(runs: readonly RunRecord[], fsyncP99Ms: number, reps: number): PlatformVerdictsV2 {
  const wa = {} as Record<StrategyId, HandoffVerdict>;
  const wb = {} as Record<StrategyId, HandoffVerdict>;
  for (const v of STRATEGIES) {
    const waRuns = byRep(runs, 'WA', v);
    const wbRuns = byRep(runs, 'WB', v);
    wa[v] = judgeHandoff(waRuns.map((r) => r.handoffDelay?.p99 ?? 0), fsyncP99Ms, { complete: waRuns.every((r) => r.complete), reps });
    wb[v] = judgeHandoff(wbRuns.map((r) => r.handoffDelayB?.p99 ?? 0), fsyncP99Ms, { complete: wbRuns.every((r) => r.complete), reps });
  }
  return { fsyncP99Ms, wa, wb };
}

/** v2's result rows (Amendment 1 §A1.6). */
export function resultRowsV2(platform: Platform, v: PlatformVerdictsV2): string[] {
  const rows: string[] = [];
  for (const [label, cell] of [['WA-v2', v.wa], ['WB-v2', v.wb]] as const) {
    for (const s of STRATEGIES) {
      const h = cell[s];
      rows.push(`| ${label} | ${platform} | ${s} | ${fmt(h.handoff?.ci.upper)} | ${fmt(h.line)} | ${h.pass ? 'PASS' : 'FAIL'} |`);
    }
  }
  return rows;
}

/** Reported comparisons (not judged): per cell and variant, HL of the paired added p99 and medians of run statistics. */
function reportedSummaries(runs: readonly RunRecord[]): Record<string, unknown>[] {
  const cells = [...new Set(runs.map((r) => r.cell))];
  const out: Record<string, unknown>[] = [];
  const med = (xs: number[]): number | null => (xs.length === 0 ? null : r4(percentile(xs, 0.5)));
  const finite = (xs: (number | undefined)[]): number[] => xs.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  for (const cell of cells) {
    for (const variant of VARIANT_ORDER) {
      const rs = byRep(runs, cell, variant);
      if (rs.length === 0) continue;
      const added = variant === 'B' ? [] : pairedP99(runs, cell, variant).filter((x) => Number.isFinite(x));
      out.push({
        cell,
        variant,
        reps: rs.length,
        complete: rs.every((r) => r.complete),
        e2eP99MedianMs: med(finite(rs.map((r) => r.e2e?.p99))),
        addedP99HlMs: added.length > 0 ? r4(hodgesLehmann(added)) : null,
        lockWaitP99MedianMs: med(finite(rs.map((r) => r.lockWait?.p99))),
        lockWaitMaxMs: rs.length ? Math.max(...finite(rs.map((r) => r.lockWait?.max))) : null,
        holdP99MedianMs: med(finite(rs.map((r) => r.hold?.p99))),
        handoffP99MedianMs: med(finite(rs.map((r) => r.handoff?.p99))),
        handoffDelayP99MedianMs: med(finite(rs.map((r) => (cell.startsWith('WB') ? r.handoffDelayB?.p99 : r.handoffDelay?.p99)))),
        overtakeP99Median: med(finite(rs.map((r) => (cell.startsWith('WB') ? r.overtakesB?.p99 : r.overtakes?.p99)))),
        overtakeMax: Math.max(0, ...finite(rs.map((r) => (cell.startsWith('WB') ? r.overtakesB?.max : r.overtakes?.max)))),
        conflictsMedian: med(rs.map((r) => r.conflicts)),
        busyE2eP99MedianMs: cell.startsWith('WB') ? med(finite(rs.map((r) => r.e2eBusy?.p99))) : null,
        cpuPctMax: Math.max(0, ...rs.flatMap((r) => r.cpuPct)),
      });
    }
  }
  return out;
}

// ─── Processes ──────────────────────────────────────────────────────────────

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const COPY_PATH = join(HERE, 'copy.ts');
const CHILD_ENV_KEYS = ['PATH', 'HOME', 'NODE_OPTIONS', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot'] as const;

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_KEYS) if (process.env[key] !== undefined) env[key] = process.env[key];
  return env;
}

function loaderArgs(): string[] {
  if (!process.execArgv.some((a) => a.includes('tsx'))) throw new Error('lock-handoff: run through tsx (npx tsx …), so every child uses the same toolchain');
  return [...process.execArgv, '--disable-warning=ExperimentalWarning'];
}

class HarnessError extends Error {}

/** One child process and its event stream. */
class Child {
  private readonly proc: ChildProcess;
  private readonly seen = new Set<string>();
  private readonly waiters = new Map<string, () => void>();
  private failure: Error | null = null;
  private onFailure: ((err: Error) => void)[] = [];

  constructor(execArgv: readonly string[], spec: ProcessSpec, readonly label: string) {
    this.proc = spawn(process.execPath, [...execArgv, COPY_PATH], { cwd: REPO_ROOT, env: childEnv(), stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = '';
    this.proc.stdout!.setEncoding('utf8');
    this.proc.stdout!.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let ev: { ev?: string; message?: string };
        try {
          ev = JSON.parse(line) as typeof ev;
        } catch {
          this.fail(new HarnessError(`${label}: printed a non-JSON line`));
          continue;
        }
        if (ev.ev === 'error') this.fail(new HarnessError(`${label}: ${ev.message ?? 'failed'}`));
        else if (ev.ev) {
          this.seen.add(ev.ev);
          this.waiters.get(ev.ev)?.();
        }
      }
    });
    this.proc.on('exit', (code) => {
      if (!this.seen.has('done')) this.fail(new HarnessError(`${label}: exited with ${String(code)} before finishing`));
    });
    this.proc.stdin!.write(`${JSON.stringify(spec)}\n`);
  }

  private fail(err: Error): void {
    if (this.failure) return;
    this.failure = err;
    for (const f of this.onFailure) f(err);
  }

  send(cmd: string): void {
    this.proc.stdin!.write(`${JSON.stringify({ cmd })}\n`);
  }

  /** Resolves true when `ev` arrives, false on timeout; rejects if the child fails. */
  waitFor(ev: string, timeoutMs: number): Promise<boolean> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.seen.has(ev)) return Promise.resolve(true);
    return new Promise<boolean>((done, fail) => {
      const timer = setTimeout(() => {
        this.waiters.delete(ev);
        done(false);
      }, timeoutMs);
      this.waiters.set(ev, () => {
        clearTimeout(timer);
        this.waiters.delete(ev);
        done(true);
      });
      this.onFailure.push((err) => {
        clearTimeout(timer);
        fail(err);
      });
    });
  }

  kill(): void {
    this.proc.kill('SIGKILL');
  }

  exited(): Promise<void> {
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) return Promise.resolve();
    return new Promise((done) => this.proc.once('exit', () => done()));
  }
}

const all = async (children: readonly Child[], ev: string, timeoutMs: number): Promise<boolean> =>
  (await Promise.all(children.map((c) => c.waitFor(ev, timeoutMs)))).every(Boolean);

interface SessionContext {
  readonly sessionDir: string;
  readonly counts: Counts;
  readonly spinNs: bigint;
  readonly execArgv: readonly string[];
  readonly chain: boolean;
}

/** Runs one planned run in fresh processes and returns its record. */
async function runOne(planned: PlannedRun, seq: number, ctx: SessionContext): Promise<RunRecord> {
  const t0 = performance.now();
  const dir = join(ctx.sessionDir, `r${seq}`);
  mkdirSync(dir, { mode: 0o700 });
  const locks = join(dir, 'locks');
  mkdirSync(locks, { mode: 0o700 });
  chmodSync(locks, 0o700);
  const paths = { journal: join(dir, 'journal'), lock: join(locks, 'write.lock'), bell: join(dir, 'doorbell'), socket: '' };
  initLockDatabase(paths.lock);
  writeFileSync(paths.journal, '', { mode: 0o600 });
  writeFileSync(paths.bell, '\0', { mode: 0o600 });
  const isII = planned.variant === 'II';
  if (isII) paths.socket = socketDirectory(join(dir, 'relay'));
  const shapes = copyShapes(planned.workload, planned.variant, ctx.counts);
  const base = { variant: planned.variant, layer: planned.layer, workload: planned.workload, spinNs: String(ctx.spinNs) };
  const label = `${planned.cell}/${planned.variant} rep ${planned.rep}`;
  const children: Child[] = [];
  let gate: Child | null = null;
  try {
    if (isII) {
      const spec: ProcessSpec = {
        ...base,
        role: 'gate',
        index: -1,
        closedWorkers: 0,
        closedWarm: 0,
        closedTarget: null,
        opener: null,
        wd: shapes[0]!.wd,
        writerNumber: 1,
        paths: { ...paths, result: join(dir, 'gate.json') },
      };
      gate = new Child(ctx.execArgv, spec, `${label} gate`);
      if (!(await gate.waitFor('ready', CHILD_GRACE_MS))) throw new HarnessError(`${label}: the gate did not start`);
    }
    shapes.forEach((shape, index) => {
      const spec: ProcessSpec = { ...base, ...shape, role: 'copy', index, writerNumber: index + 1, paths: { ...paths, result: join(dir, `copy-${index}.json`) } };
      children.push(new Child(ctx.execArgv, spec, `${label} copy ${index}`));
    });
    if (!(await all(children, 'ready', CHILD_GRACE_MS))) throw new HarnessError(`${label}: a copy did not start`);
    let incomplete: string | null = null;
    gate?.send('warm');
    for (const c of children) c.send('warm');
    if (!(await all(children, 'warmed', RUN_DEADLINE_MS))) incomplete = 'warm-up passed the run deadline';
    const loadBefore = loadavg().map((x) => r3(x));
    if (incomplete === null) {
      gate?.send('measure');
      for (const c of children) c.send('measure');
      if (!(await all(children, 'measured', RUN_DEADLINE_MS))) incomplete = 'measuring passed the run deadline';
    }
    for (const c of children) c.send('stop');
    if (!(await all(children, 'done', CHILD_GRACE_MS))) throw new HarnessError(`${label}: a copy did not stop`);
    if (gate) {
      gate.send('stop');
      if (!(await gate.waitFor('done', CHILD_GRACE_MS))) throw new HarnessError(`${label}: the gate did not stop`);
    }
    await Promise.all([...children, ...(gate ? [gate] : [])].map((c) => c.exited()));
    const results = [...shapes.map((_, i) => join(dir, `copy-${i}.json`)), ...(gate ? [join(dir, 'gate.json')] : [])].map(
      (p) => JSON.parse(readFileSync(p, 'utf8')) as ProcessResult,
    );
    const complete = incomplete === null && results.every((r) => r.complete);
    const journal = checkJournal(paths.journal, { chain: ctx.chain });
    return analyseRun(planned, seq, results, {
      complete,
      incomplete: incomplete ?? (complete ? null : 'a copy did not finish its measured calls'),
      loadBefore,
      processWallMs: Math.round(performance.now() - t0),
      journal,
    });
  } finally {
    for (const c of [...children, ...(gate ? [gate] : [])]) c.kill();
    rmSync(dir, { recursive: true, force: true });
  }
}

// ─── Self-check: the lock across processes ──────────────────────────────────

/**
 * The probe each self-check child runs (plain CommonJS, so it needs no
 * loader). It never throws: every command gets one line back, which the
 * parent judges.
 * - At start it tries the lock once and says `got`, `busy` or `error …`.
 * - `again` tries once more.
 * - `commit` releases a lock it holds (`released`), or says
 *   `no-transaction` when it holds none.
 * The probe tracks what it holds itself, rather than asking
 * `db.isTransaction`, which Node 22.13 lacks.
 */
export const LOCK_PROBE = `
const { DatabaseSync } = require('node:sqlite');
const say = (s) => process.stdout.write(s + '\\n');
const why = (e) => String((e && e.message) || e).split('\\n')[0];
let db;
let held = false;
try {
  db = new DatabaseSync(process.argv[1]);
  db.exec('PRAGMA busy_timeout = 0');
} catch (e) {
  say('error ' + why(e));
  process.exit(1);
}
const attempt = () => {
  if (held) return 'got';
  try { db.exec('BEGIN EXCLUSIVE'); held = true; return 'got'; }
  catch (e) { return e && e.errcode === 5 ? 'busy' : 'error ' + why(e); }
};
say(attempt());
require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
  if (l === 'again') say(attempt());
  else if (l === 'commit') {
    if (!held) { say('no-transaction'); return; }
    try { db.exec('COMMIT'); held = false; say('released'); } catch (e) { say('error ' + why(e)); }
  } else if (l === 'exit') process.exit(0);
  else say('error unknown command ' + JSON.stringify(l));
});
`;

/** How long a probe has to answer one line. Generous: it answers in milliseconds; this only stops a hang. */
export const PROBE_ANSWER_MS = 15_000;

/** One probe child: `next()` resolves with its next line, or rejects on its death, an error, or no answer in time. */
export interface Probe {
  readonly name: string;
  send(line: string): void;
  next(): Promise<string>;
  kill(): void;
}

export function startProbe(name: string, lockPath: string, answerMs = PROBE_ANSWER_MS, script = LOCK_PROBE): Probe {
  const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', script, lockPath], {
    env: childEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines: string[] = [];
  const waiting: { resolve: (line: string) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }[] = [];
  let dead: Error | null = null;
  let stderr = '';
  let buf = '';
  const die = (why: string): void => {
    if (dead) return;
    const last = stderr.trim().split('\n').filter(Boolean).at(-1);
    dead = new Error(`${name} ${why}${last ? ` (${last.slice(0, 200)})` : ''}`);
    for (const w of waiting.splice(0)) {
      clearTimeout(w.timer);
      w.reject(dead);
    }
  };
  proc.stdout!.setEncoding('utf8');
  proc.stdout!.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const w = waiting.shift();
      if (w) {
        clearTimeout(w.timer);
        w.resolve(line);
      } else lines.push(line);
    }
  });
  proc.stderr!.setEncoding('utf8');
  proc.stderr!.on('data', (chunk: string) => {
    if (stderr.length < 4096) stderr += chunk;
  });
  proc.stdin!.on('error', () => undefined);
  proc.on('error', (err) => die(`could not start: ${err.message}`));
  proc.on('exit', (code, signal) => die(`exited (${signal ?? code}) before answering`));
  return {
    name,
    send: (line) => {
      if (!dead) proc.stdin!.write(`${line}\n`);
    },
    next: () => {
      if (lines.length > 0) return Promise.resolve(lines.shift()!);
      if (dead) return Promise.reject(dead);
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          const i = waiting.findIndex((w) => w.timer === timer);
          if (i >= 0) waiting.splice(i, 1);
          reject(new Error(`${name} gave no answer within ${answerMs} ms`));
        }, answerMs);
        waiting.push({ resolve, reject, timer });
      });
    },
    kill: () => {
      proc.kill('SIGKILL');
    },
  };
}

/**
 * RT-17-style check in child processes, in a fixed order (no start-up race):
 * 1. a holder takes the free lock;
 * 2. only then two more processes start, and both are refused;
 * 3. the holder releases;
 * 4. one refused process takes the lock while the other's failed attempt
 *    still has its connection open, which shows a failed attempt leaves no
 *    lock behind;
 * 5. that one releases, and the other takes the lock on its open connection.
 * `commit` only goes to a process that reported `got`. A probe that dies,
 * errs or doesn't answer in time is a failure with its reason, never a wait.
 * `script` replaces the probe only in tests.
 */
export async function lockSelfCheck(dir: string, answerMs = PROBE_ANSWER_MS, script = LOCK_PROBE): Promise<string[]> {
  const path = join(dir, 'self-check.lock');
  initLockDatabase(path);
  const failures: string[] = [];
  const started: Probe[] = [];
  const start = (name: string): Probe => {
    const p = startProbe(name, path, answerMs, script);
    started.push(p);
    return p;
  };
  /** Sends `line` (if any) to `p` and checks its answer; records a failure and returns false otherwise. */
  const expectAnswer = async (p: Probe, line: string | null, want: string, step: string): Promise<boolean> => {
    if (line !== null) p.send(line);
    let got: string;
    try {
      got = await p.next();
    } catch (err) {
      failures.push(`lock self-check: ${step}: ${(err as Error).message}`);
      return false;
    }
    if (got === want) return true;
    failures.push(`lock self-check: ${step}: ${p.name} answered ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
    return false;
  };
  try {
    const holder = start('holder');
    if (!(await expectAnswer(holder, null, 'got', 'a process takes the free lock'))) return failures;
    const waiter = start('waiter');
    const third = start('third');
    const waiterRefused = await expectAnswer(waiter, null, 'busy', 'a second process is refused while the lock is held');
    const thirdRefused = await expectAnswer(third, null, 'busy', 'a third process is refused while the lock is held');
    if (!(await expectAnswer(holder, 'commit', 'released', 'the holder releases the lock'))) return failures;
    if (!waiterRefused || !thirdRefused) return failures;
    if (!(await expectAnswer(third, 'again', 'got', 'after the release, a process takes the lock while a failed attempt still has its connection open'))) {
      return failures;
    }
    if (!(await expectAnswer(third, 'commit', 'released', 'the third process releases the lock'))) return failures;
    await expectAnswer(waiter, 'again', 'got', 'a refused process takes the free lock on its open connection');
    return failures;
  } finally {
    for (const p of started) p.kill();
  }
}

// ─── Environment ────────────────────────────────────────────────────────────

function git(args: string[]): string {
  try {
    return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

function sqliteInfo(): { version: string; setlkTimeout: boolean } {
  const db = new DatabaseSync(':memory:');
  try {
    const version = (db.prepare('SELECT sqlite_version() AS v').get() as { v: string }).v;
    const options = (db.prepare('PRAGMA compile_options').all() as { compile_options: string }[]).map((r) => r.compile_options);
    return { version, setlkTimeout: options.some((o) => o.includes('SETLK_TIMEOUT')) };
  } finally {
    db.close();
  }
}

/** Other vitest or tsx processes on the machine, not this process or its ancestors (board machine idle check). */
function otherTestProcesses(): number {
  let out = '';
  try {
    out = execFileSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' });
  } catch {
    return 0;
  }
  const rows = out
    .split('\n')
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3]! }));
  const parent = new Map(rows.map((r) => [r.pid, r.ppid]));
  const mine = new Set<number>();
  for (let p: number | undefined = process.pid; p !== undefined && p > 1 && !mine.has(p); p = parent.get(p)) mine.add(p);
  return rows.filter((r) => !mine.has(r.pid) && /vitest|tsx/.test(r.args) && !/\bps -eo\b/.test(r.args)).length;
}

function environment(platform: Platform, dirType: DirectoryType): Record<string, unknown> {
  const rel = release();
  return {
    date: new Date().toISOString(),
    platform,
    node: process.version,
    os: { type: osType(), release: rel, arch: arch(), wsl: /microsoft/i.test(rel) },
    cpu: { model: cpus()[0]?.model ?? 'unknown', count: cpus().length },
    memoryGiB: r3(totalmem() / 2 ** 30),
    git: { commit: git(['rev-parse', 'HEAD']), clean: git(['status', '--porcelain']) === '' },
    directory: dirType,
    sqlite: sqliteInfo(),
    load: { start: loadavg().map((x) => r3(x)) },
  };
}

// ─── Main ───────────────────────────────────────────────────────────────────

interface Options {
  readonly quick: boolean;
  readonly selfCheck: boolean;
  readonly platform: Platform;
  readonly dir: string;
  readonly out: string | null;
  readonly cells: CellId[] | null;
}

export function parseArgs(argv: readonly string[]): Options {
  let quick = false;
  let selfCheck = false;
  let platform: Platform = 'dev';
  let dir = tmpdir();
  let out: string | null = null;
  let cells: CellId[] | null = null;
  const allCells = [...JUDGED_CELLS, ...REPORTED_CELLS].map((c) => c.id);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--quick') quick = true;
    else if (a === '--self-check') selfCheck = true;
    else if (a === '--platform') {
      const p = argv[++i] ?? '';
      if (!(PLATFORMS as readonly string[]).includes(p)) throw new Error(`lock-handoff: --platform must be one of ${PLATFORMS.join(', ')}`);
      platform = p as Platform;
    } else if (a === '--dir') dir = argv[++i] ?? '';
    else if (a === '--out') out = argv[++i] ?? null;
    else if (a === '--cells') {
      cells = (argv[++i] ?? '').split(',') as CellId[];
      if (cells.some((c) => !allCells.includes(c))) throw new Error(`lock-handoff: --cells takes a comma-separated list of ${allCells.join(', ')}`);
    } else throw new Error(`lock-handoff: unknown argument ${JSON.stringify(a)}; the options are --quick, --self-check, --platform, --dir, --out and --cells`);
  }
  if (!dir) throw new Error('lock-handoff: --dir needs a directory');
  if (quick && platform !== 'dev') throw new Error('lock-handoff: a quick run is never judged; drop --platform');
  if (cells !== null && !quick) throw new Error('lock-handoff: --cells is for quick runs only');
  if (!quick && platform === 'dev') throw new Error('lock-handoff: a full run needs --platform (linux-ci, board-machine or macos); use --quick for a smoke run');
  return { quick, selfCheck, platform, dir, out, cells };
}

/** One line describing a v2 decision. */
export function describeV2(d: DecisionV2): string {
  switch (d.kind) {
    case 'i':
      return d.line;
    case 'q10-option-1':
      return `${d.line}; Q10 option 1 (pre-authorized: handoff p99 under 1 ms) with ${d.variant}`;
    case 'board':
      return `${d.line}; stop for the board${d.missing.length > 0 ? ` (before ${d.missing.join(' and ')})` : ''}`;
    case 'pending':
      return `pending (${d.missing.join(' and ')} to run)`;
  }
}

function describeV1(d: Decision): string {
  if (d.kind === 'pending') return `pending (${d.missing.join(' and ')} to run)`;
  return d.kind === 'board' ? `${d.line} (row ${d.row ?? 'pending the other platform'})` : d.line;
}

interface ReportForCombine {
  readonly judged?: boolean;
  readonly quick?: boolean;
  readonly aborted?: string | null;
  readonly environment?: { readonly platform?: Platform; readonly git?: { readonly commit?: string } };
  readonly verdicts?: PlatformVerdicts | null;
  readonly verdictsV2?: PlatformVerdictsV2 | null;
  readonly rows?: readonly string[];
  readonly rowsV2?: readonly string[];
  readonly runs?: readonly RunRecord[];
  readonly fsync?: { readonly p99Ms: number };
}

/** A platform's verdicts recomputed from its recorded runs without `dropped` repetitions (analysis only). */
export function verdictsWithout(
  runs: readonly RunRecord[],
  fsyncP99Ms: number,
  dropped: readonly number[],
): { v1: PlatformVerdicts; v2: PlatformVerdictsV2; reps: number } {
  const kept = runs.filter((r) => !dropped.includes(r.rep));
  const reps = JUDGED_REPS - new Set(dropped).size;
  return { v1: sessionVerdicts(kept, fsyncP99Ms, reps), v2: sessionVerdictsV2(kept, fsyncP99Ms, reps), reps };
}

/**
 * `--combine`: reads judged session reports (one per platform), prints every
 * platform's v1 and v2 rows, and the decisions of both rules over the
 * required platforms. Measures nothing.
 */
function combine(args: readonly string[]): number {
  const files: string[] = [];
  const drop = new Map<string, number[]>();
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--drop-reps') {
      files.push(args[i]!);
      continue;
    }
    const [platform, list] = (args[++i] ?? '').split('=');
    const reps = list ? list.split(',').map((x) => (x.trim() === '' ? Number.NaN : Number(x))) : [];
    if (!platform || reps.length === 0 || reps.some((n) => !Number.isInteger(n) || n < 0 || n >= JUDGED_REPS)) {
      throw new Error(`lock-handoff: --drop-reps takes PLATFORM=R[,R…] with repetitions 0–${JUDGED_REPS - 1}`);
    }
    drop.set(platform, reps);
  }
  if (files.length === 0) throw new Error('lock-handoff: --combine needs at least one report');
  const v1: Partial<Record<RequiredPlatform, PlatformVerdicts>> = {};
  const v2: Partial<Record<RequiredPlatform, PlatformVerdictsV2>> = {};
  for (const file of files) {
    const r = JSON.parse(readFileSync(file, 'utf8')) as ReportForCombine;
    const platform = r.environment?.platform;
    if (!r.judged || r.quick || r.aborted || !r.verdicts || !r.verdictsV2 || platform === undefined) {
      throw new Error(`lock-handoff: ${file} is not a complete judged session report`);
    }
    const dropped = drop.get(platform);
    let verdicts = r.verdicts;
    let verdictsV2 = r.verdictsV2;
    let rows = [...(r.rows ?? []), ...(r.rowsV2 ?? [])];
    let note = '';
    if (dropped !== undefined) {
      if (!r.runs || !r.fsync) throw new Error(`lock-handoff: ${file} has no runs to recompute from`);
      const re = verdictsWithout(r.runs, r.fsync.p99Ms, dropped);
      verdicts = re.v1;
      verdictsV2 = re.v2;
      rows = [...resultRows(platform, re.v1), ...resultRowsV2(platform, re.v2)];
      note = `; WITHOUT repetition(s) ${dropped.join(', ')} (${re.reps} repetitions, F unchanged; analysis only, not the registered result)`;
    }
    console.log(`${platform} (commit ${r.environment?.git?.commit?.slice(0, 7) ?? 'unknown'}${note}):`);
    for (const row of rows) console.log(row);
    if ((REQUIRED_PLATFORMS as readonly string[]).includes(platform)) {
      const p = platform as RequiredPlatform;
      if (v1[p] || v2[p]) throw new Error(`lock-handoff: two reports for ${platform}; only the first complete session counts`);
      v1[p] = verdicts;
      v2[p] = verdictsV2;
    }
  }
  console.log(`v1: ${describeV1(decide(v1))}`);
  console.log(`v2: ${describeV2(decideV2(v2))}`);
  return 0;
}

async function main(): Promise<number> {
  if (process.argv[2] === '--combine') return combine(process.argv.slice(3));
  const opts = parseArgs(process.argv.slice(2));
  const counts = opts.quick ? QUICK_COUNTS : FULL_COUNTS;
  const reps = opts.quick ? 1 : JUDGED_REPS;
  const reportedReps = opts.quick ? [0] : REPORTED_REPS;
  if (opts.platform !== 'dev') {
    if (process.version !== JUDGED_NODE) throw new Error(`lock-handoff: a judged session needs Node ${JUDGED_NODE}, not ${process.version}`);
    if (git(['status', '--porcelain']) !== '') throw new Error('lock-handoff: a judged session needs a clean tree (commit first)');
  }
  if (opts.platform === 'board-machine') {
    const others = otherTestProcesses();
    const load = loadavg()[0]!;
    if (others > 0 || load >= BOARD_LOAD_LIMIT) {
      throw new Error(`lock-handoff: the board machine is not idle (${others} other vitest/tsx processes, load ${load.toFixed(2)}); wait and retry`);
    }
  }
  const sessionDir = mkdtempSync(join(resolve(opts.dir), 'mcpack-tm9-'));
  chmodSync(sessionDir, 0o700);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outPath = resolve(opts.out ?? join(tmpdir(), `mcpack-tm9-${opts.platform}${opts.quick ? '-quick' : ''}-${stamp}.json`));
  const failures: string[] = [];
  const references: FsyncReference[] = [];
  const runs: RunRecord[] = [];
  let aborted: string | null = null;
  let env: Record<string, unknown> = {};
  let f50 = 0;
  try {
    const dirType = checkSessionDirectory(sessionDir);
    env = environment(opts.platform, dirType);
    console.log(`T-M9: platform ${opts.platform}${opts.quick ? ' (quick, not judged)' : ''}, Node ${process.version}, ${dirType.name} (${dirType.type})`);
    if (opts.selfCheck) {
      failures.push(...(await lockSelfCheck(sessionDir)));
      console.log(`self-check: lock across processes ${failures.length === 0 ? 'OK' : 'FAILED'}`);
    }
    const execArgv = loaderArgs();
    const steps = sessionPlan(reps, reportedReps, opts.cells);
    const total = steps.filter((s) => s.kind === 'run').length;
    let seq = 0;
    let spinNs = 0n;
    for (const step of steps) {
      if (step.kind === 'reference') {
        const ref = await fsyncReference(sessionDir, counts.referenceSamples);
        references.push(ref);
        if (step.after === 'start') {
          f50 = ref.p50Ms;
          spinNs = BigInt(Math.round(ref.p50Ms * 1e6));
        }
        console.log(`fsync reference (${step.after === 'start' ? 'before the session' : `after rep ${step.after}`}): p50 ${ref.p50Ms} ms, p99 ${ref.p99Ms} ms, n ${ref.n}`);
        continue;
      }
      const record = await runOne(step, seq, { sessionDir, counts, spinNs, execArgv, chain: opts.selfCheck });
      runs.push(record);
      seq++;
      console.log(
        `[${seq}/${total}] rep ${step.rep} ${step.cell} ${step.variant}: ${record.complete ? '' : `INCOMPLETE (${record.incomplete}) `}` +
          `e2e p99 ${fmt(record.e2e?.p99)} ms, lock wait p99 ${fmt(record.lockWait?.p99)} ms, overtakes p99 ${record.overtakes?.p99 ?? '-'}` +
          `${record.overtakesB ? ` (B ${record.overtakesB.p99})` : ''}, ${record.journal.batches} batches`,
      );
    }
  } catch (err) {
    aborted = err instanceof Error ? err.message : String(err);
    console.error(`T-M9: session aborted: ${aborted}`);
  } finally {
    rmSync(sessionDir, { recursive: true, force: true });
  }

  const fP99 = references.length > 0 ? r4(median(references.map((r) => r.p99Ms))) : Number.NaN;
  const verdicts = aborted === null && runs.length > 0 ? sessionVerdicts(runs, fP99, reps) : null;
  const rows = verdicts ? resultRows(opts.platform, verdicts) : [];
  const required = opts.platform === 'linux-ci' || opts.platform === 'board-machine';
  const decision = verdicts && required ? decide({ [opts.platform]: verdicts }) : null;
  const verdictsV2 = aborted === null && runs.length > 0 ? sessionVerdictsV2(runs, fP99, reps) : null;
  const rowsV2 = verdictsV2 ? resultRowsV2(opts.platform, verdictsV2) : [];
  const decisionV2 = verdictsV2 && required ? decideV2({ [opts.platform]: verdictsV2 }) : null;
  const report = {
    test: 'T-M9 lock handoff (plan 19-01)',
    registration: '.planning/phases/19-sealed-policy-shared-journal-evidence/19-TM9-lock-handoff.md',
    quick: opts.quick,
    judged: !opts.quick && opts.platform !== 'dev',
    selfCheck: opts.selfCheck,
    method: 'process per run; alternating order; 15 reps judged (WA, WB at L1), 5 reported; HL + exact Wilcoxon 95% CI; floor-index percentiles',
    environment: { ...env, load: { ...(env.load as object), end: loadavg().map((x) => r3(x)) } },
    counts,
    aborted,
    fsync: { references, p99Ms: fP99, p50BeforeMs: f50 },
    verdicts,
    rows,
    decisionFromThisPlatformAlone: decision,
    verdictsV2,
    rowsV2,
    decisionV2FromThisPlatformAlone: decisionV2,
    reported: reportedSummaries(runs),
    runs,
  };
  const text = JSON.stringify(report, null, 2);
  if (containsLocalPath(text, REPO_ROOT)) {
    console.error('T-M9: the report would contain an absolute local path; not written');
    return 1;
  }
  writeFileSync(outPath, text);
  console.log(`report: ${outPath}`);
  if (rows.length > 0) {
    console.log(opts.quick ? 'result rows (quick: not judged, never recorded):' : 'result rows:');
    for (const row of [...rows, ...rowsV2]) console.log(row);
    console.log(`F (fsync_p99, median of ${references.length} references) = ${fP99} ms; F50 = ${f50} ms`);
    if (decision && decision.kind !== 'pending') console.log(`${decision.line}${decision.kind === 'board' ? ` (row ${decision.row ?? 'pending the other platform'})` : ''} [this platform alone]`);
    else if (required) console.log(`no decision from this platform alone; ${DECISION_BOARD} needs every variant ruled out`);
    if (decisionV2) console.log(`v2: ${describeV2(decisionV2)} [this platform alone]`);
  }
  if (aborted !== null) return 1;
  if (opts.selfCheck) {
    if (runs.some((r) => !r.journal.chainChecked)) failures.push('self-check: a journal was not chain-checked');
    if (runs.length === 0) failures.push('self-check: no run completed');
    console.log(failures.length === 0 ? 'self-check: OK' : `self-check: FAILED\n${failures.join('\n')}`);
    return failures.length === 0 ? 0 : 1;
  }
  return 0;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}
